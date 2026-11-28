/**
 * QQ 桥接进程的控制与观测。
 *
 * 合体插件**不重写桥接**：QQ 消息、SnowLuma 连接、会话映射仍然由
 * <surfcore>/src/bridge.js 那个进程负责（它是被验证过的那一份）。
 * 这里只做四件事：探活、读状态、启停/重启、把错误翻译成人话。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  BRIDGE_SUPERVISOR_LOG, QQBOT_ROOT, QQ_CONFIG, QQ_LOCK_FILE, QQ_STATE_DIR,
  findNodeExe,
} from './paths.js';
import { readJson } from './store.js';

function consolePort() {
  const cfg = readJson(QQ_CONFIG, {}) ?? {};
  return Number(cfg.consolePort) || 3100;
}

export function consoleBase() {
  return `http://127.0.0.1:${consolePort()}`;
}

export function consoleToken() {
  const cfg = readJson(QQ_CONFIG, {}) ?? {};
  const configured = String(cfg.consoleToken ?? '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  try { return fs.readFileSync(path.join(QQ_STATE_DIR, 'console-token'), 'utf8').trim(); } catch { return ''; }
}

export function portOpen(port = consolePort(), host = '127.0.0.1', timeout = 900) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function lockPid() {
  try {
    const raw = fs.readFileSync(QQ_LOCK_FILE, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

const CONSOLE_AUTH_ERROR = '未授权：请提供控制台访问令牌';
const CONSOLE_ID_HEADER = 'x-dsh-social-hub-bridge';
const PROBE_TIMEOUT_MS = 900;
const START_TIMEOUT_MS = 30_000;
const TRIAL = process.env.DSH_SOCIAL_HUB_TRIAL === '1';
let trialChild;
let trialDisposed = false;

function normalizeRoot(root) {
  const normalized = path.normalize(root);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

const CONSOLE_ID = createHash('sha256').update(normalizeRoot(QQBOT_ROOT)).digest('hex');

async function requestConsole(port, pathname, { token, nonce, method = 'GET', body, timeoutMs = 4000 } = {}) {
  // 桥接控制台的写操作强制 application/json（CSRF 防护，见 src/bridge.js 的 415 分支）。
  // POST 不带参数时也必须发 `{}` —— 否则 content-type 缺失，桥接直接 415
  // 「请求必须是 application/json」，调用方只会看到一句莫名其妙的失败
  // （「立即分享一次」就这么哑过一次，2026-10-23）。
  const isWrite = String(method).toUpperCase() !== 'GET';
  const payload = body === undefined ? (isWrite ? {} : null) : body;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...(token ? { 'x-console-token': token } : {}),
        ...(nonce ? { 'x-dsh-social-hub-nonce': nonce } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
    return {
      ok: response.ok, status: response.status, data,
      identity: response.headers.get(CONSOLE_ID_HEADER),
      proof: response.headers.get('x-dsh-social-hub-proof'),
    };
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

function consoleFailure(code, port, portOpen, error, hint, httpStatus = 0) {
  return { ok: false, running: false, code, port, portOpen, portOccupied: code === 'BRIDGE_PORT_OCCUPIED', pid: null, error, hint, httpStatus };
}

async function inspectConsole(port, timeoutMs = PROBE_TIMEOUT_MS) {
  const occupied = (httpStatus) => consoleFailure(
    'BRIDGE_PORT_OCCUPIED', port, true, `端口 ${port} 已被其他进程占用，无法确认是当前 QQ 桥接。`,
    '请为 QQ 桥接配置一个空闲端口。', httpStatus,
  );
  const authFailed = () => consoleFailure(
    'BRIDGE_AUTH_FAILED', port, true, 'QQ 桥接控制台令牌缺失或不匹配。',
    '请核对 config.json 中的 consoleToken 或 state/console-token。', 401,
  );
  if (!(await portOpen(port, '127.0.0.1', timeoutMs))) {
    return consoleFailure('BRIDGE_NOT_RUNNING', port, false, 'QQ 桥接控制台未监听。',
      '点「启动 QQ 桥接」，或双击 surfcore 目录里的 start.bat。');
  }

  const nonce = randomBytes(16).toString('hex');
  const challenge = await requestConsole(port, '/api/status', { nonce, timeoutMs });
  const priorLockPid = lockPid();
  const current = challenge.identity === CONSOLE_ID;
  // 仍在运行的旧版本没有身份头。只有旧鉴权响应与本地活锁同时存在时才兼容。
  const legacy = !TRIAL && challenge.identity === null && pidAlive(priorLockPid);
  if (challenge.status !== 401 || challenge.data?.ok !== false || challenge.data?.error !== CONSOLE_AUTH_ERROR || (!current && !legacy)) {
    return occupied(challenge.status);
  }
  const token = consoleToken();
  if (!token) return authFailed();
  if (current) {
    const expected = createHmac('sha256', token).update(`${CONSOLE_ID}:${nonce}`).digest();
    if (!/^[a-f0-9]{64}$/.test(challenge.proof ?? '') || !timingSafeEqual(expected, Buffer.from(challenge.proof, 'hex'))) {
      return authFailed();
    }
  }

  const result = await requestConsole(port, '/api/status', { token, timeoutMs });
  if (result.status === 401 || result.status === 403) return authFailed();
  if (!result.ok) {
    return consoleFailure('BRIDGE_STATUS_UNAVAILABLE', port, true, '读取 QQ 桥接控制台状态失败。',
      '请查看 QQ 桥接日志后重试。', result.status);
  }
  const { root, mode, currentMode, dshReady } = result.data ?? {};
  if ((current && result.identity !== CONSOLE_ID)
    || typeof root !== 'string' || !path.isAbsolute(root) || normalizeRoot(root) !== normalizeRoot(QQBOT_ROOT)
    || typeof (mode ?? currentMode) !== 'string' || typeof dshReady !== 'boolean') {
    return occupied(result.status);
  }
  const pid = current ? result.data.pid : priorLockPid;
  if (!Number.isInteger(pid) || pid <= 0 || pid !== lockPid() || !pidAlive(pid)) return occupied(result.status);
  return { ...mapStatusPayload(result.data, { port, pid }), data: result.data, token, httpStatus: result.status, legacy };
}

/** 先验证控制台身份，再发送管理请求。 */
export async function callBridge(pathname, options = {}) {
  const port = consolePort();
  const { ok, token, data, httpStatus, error, code } = await inspectConsole(port);
  if (!ok) return { ok: false, status: httpStatus, error, code };
  if (pathname === '/api/status' && String(options.method ?? 'GET').toUpperCase() === 'GET') {
    return { ok: true, status: httpStatus, data };
  }
  const { identity, proof, ...result } = await requestConsole(port, pathname, { ...options, token });
  return result;
}

/** `running` 表示当前仓库的控制台已通过鉴权并返回有效状态。 */
export async function status() {
  const { token, data, legacy, ...view } = await inspectConsole(consolePort());
  return view;
}

/**
 * 把 `/api/status` 的原始返回映射成设置页/启动弹窗用的视图。
 *
 * 单独抽出来只为一件事：**可回归**。这里漏一个字段不会报错，只会让调用方
 * 的判据恒为 undefined —— `dshReady` 就这么漏过一次，导致启动完成弹窗永远
 * 显示「DSH 还没连上」（tests/… 里现在盯着它）。
 *
 * @param data - `/api/status` 的 JSON。
 * @param options.port - 控制台端口（默认取 config.json）。
 * @param options.pid - 锁文件里的 pid（默认现读）。
 */
export function mapStatusPayload(data = {}, { port = consolePort(), pid } = {}) {
  const payload = data ?? {};
  return {
    ok: true,
    running: true,
    port,
    portOpen: true,
    portOccupied: false,
    pid: pid === undefined ? lockPid() : pid,
    root: payload.root ?? null,
    dshBaseUrl: payload.dshBaseUrl ?? null,
    // 必须原样透出：启动完成弹窗的判据是 `bridge.dshReady === true`
    // （见 lib/index.js 的 allReady）。以前这里漏了这个字段，于是判据恒为 undefined，
    // 弹窗永远等满 180 秒再误报「DSH 还没连上」。
    dshReady: payload.dshReady === true,
    mode: payload.mode ?? payload.currentMode ?? null,
    dsh: payload.dsh ?? null,
    snowluma: payload.snowluma ?? null,
    // 今日唤醒额度：设置页用它判断「今天还能不能叫醒它」。
    wakeGuard: payload.wakeGuard ?? null,
    sessions: payload.sessions ?? null,
    // 对话收尾：设置页卡片读它（最近一次收在哪 / 下次怎么接 / 当前判断）。
    closure: payload.closure ?? null,
    activityTail: typeof payload.activity === 'string' ? payload.activity.split('\n').slice(-8).join('\n') : '',
    raw: {
      mode: payload.mode ?? null,
      socialV2Paused: payload.socialV2Paused ?? null,
      allowGroups: payload.allowGroups ?? null,
      allowPrivate: payload.allowPrivate ?? null,
    },
  };
}

function appendSupervisorLog(text) {
  try {
    const line = `[${new Date().toISOString()}] ${String(text).replace(/\s+$/, '')}\n`;
    fs.mkdirSync(path.dirname(BRIDGE_SUPERVISOR_LOG), { recursive: true });
    fs.appendFileSync(BRIDGE_SUPERVISOR_LOG, line);
  } catch {}
}

let starting;

/** 只有当前仓库的已鉴权控制台能满足启动请求。 */
export function start(options = {}) {
  if (!starting) starting = startBridge(options).finally(() => { starting = undefined; });
  return starting;
}

async function startBridge({ dshWebUrl = '' } = {}) {
  const port = consolePort();
  const before = await inspectConsole(port);
  if (before.running) {
    if (TRIAL && before.pid !== trialChild?.child.pid) {
      return { ok: false, code: 'BRIDGE_NOT_OWNED', error: '试用不会接管它没有启动的 QQ 桥接。' };
    }
    return { ok: true, already: true, message: '桥接已经在跑' };
  }
  if (before.portOpen) return before;
  if (TRIAL && trialDisposed) return { ok: false, error: '试用已关闭。' };
  const env = { ...process.env };
  if (dshWebUrl) env.DSH_WEB_URL = String(dshWebUrl);
  // 直接 spawn node.exe，不经过 cmd/start.bat：
  // Windows 11 的默认终端会把 start.bat 里的 node 控制台托管成 WindowsTerminal 窗口，
  // 即使 cmd 用了 windowsHide 也仍会弹一个标题为“node src/bridge.js”的黑框。
  // 桥接启动时会自己收紧 state/ ACL，所以这里不需要 start.bat 的那一步；
  // 手动双击 start.bat 仍然保留（可见日志 + 崩溃循环）。
  const nodeExe = findNodeExe();
  if (!/^node(\.exe)?$/i.test(path.basename(String(nodeExe)))) {
    return { ok: false, error: `找不到真正的 node.exe（当前解析到 ${nodeExe}）` };
  }
  const child = spawn(nodeExe, [path.join(QQBOT_ROOT, 'src', 'bridge.js')], {
    cwd: QQBOT_ROOT,
    env,
    detached: !TRIAL,
    stdio: 'ignore',
    windowsHide: true,
  });
  const owned = { child, exited: false, outcome: null };
  owned.done = new Promise((resolve) => {
    function finish(error) {
      owned.exited = true;
      owned.outcome = error;
      if (trialChild === owned) trialChild = undefined;
      resolve();
    }
    child.once('exit', (code, signal) => finish(`QQ 桥接进程已退出（${code ?? signal}）。`));
    child.once('error', (error) => finish(`QQ 桥接进程启动失败：${error.message}`));
  });
  if (TRIAL) trialChild = owned;
  child.unref();
  appendSupervisorLog(`已请求启动 bridge.js（无窗口，pid ${child.pid ?? '?'}，DSH=${env.DSH_WEB_URL ?? 'config'}）`);
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await Promise.race([owned.done, new Promise((resolve) => setTimeout(resolve, 500))]);
    if (owned.exited) return { ok: false, error: owned.outcome, log: BRIDGE_SUPERVISOR_LOG };
    if (TRIAL && trialDisposed) break;
    const after = await inspectConsole(port, Math.max(1, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now())));
    if (after.running && after.pid === child.pid && !owned.exited && !(TRIAL && trialDisposed)) {
      return { ok: true, started: true, message: '桥接已启动' };
    }
    if (after.portOccupied || after.code === 'BRIDGE_AUTH_FAILED' || after.running) {
      if (TRIAL) await stopOwnedTrial(owned);
      return after.running ? { ok: false, code: 'BRIDGE_NOT_OWNED', error: '控制台不是本次启动的 QQ 桥接进程。' } : after;
    }
  }
  if (TRIAL) await stopOwnedTrial(owned);
  return { ok: false, error: '启动后 30 秒内未能验证 QQ 桥接控制台，请查看桥接日志', log: BRIDGE_SUPERVISOR_LOG };
}

async function stopOwnedTrial(owned) {
  if (!owned || owned.exited) return true;
  owned.child.ref();
  try {
    owned.child.kill();
    let timer;
    try {
      await Promise.race([owned.done, new Promise((resolve) => { timer = setTimeout(resolve, 4000); })]);
    } finally {
      clearTimeout(timer);
    }
    return owned.exited;
  } finally {
    owned.child.unref();
  }
}

/** 试用卸载只停止本插件启动的子进程。 */
export async function disposeTrialBridge() {
  if (!TRIAL) return true;
  trialDisposed = true;
  return stopOwnedTrial(trialChild);
}

export async function stop() {
  if (TRIAL && trialChild) {
    const stopped = await stopOwnedTrial(trialChild);
    return stopped ? { ok: true, stopped: true, message: '桥接已停止' } : { ok: false, error: '试用桥接尚未退出。' };
  }
  const before = await inspectConsole(consolePort());
  if (!before.portOpen) return { ok: true, already: true, message: '桥接本来就没在跑' };
  if (!before.running) return before;
  if (TRIAL) return { ok: false, code: 'BRIDGE_NOT_OWNED', error: '试用不会停止它没有启动的 QQ 桥接。' };
  if (process.platform === 'win32') {
    const script = path.join(QQBOT_ROOT, 'scripts', 'stop-qq-bot.ps1');
    if (!fs.existsSync(script)) return { ok: false, error: `找不到 ${script}` };
    const result = await new Promise((resolve) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ExpectedPid', String(before.pid)], {
        cwd: QQBOT_ROOT,
        windowsHide: true,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('exit', (code) => resolve({ code, out: out.slice(-2000), err: err.slice(-1000) }));
      child.on('error', (error) => resolve({ code: -1, out: '', err: String(error?.message ?? error) }));
    });
    appendSupervisorLog(`stop-qq-bot.ps1 exit=${result.code} ${result.out}`);
    const stopped = !(await portOpen(before.port));
    return { ok: stopped, ...result, stopped, message: stopped ? '桥接已停止' : '未确认 QQ 桥接已停止' };
  }
  if (before.legacy) {
    return { ok: false, error: '旧版控制台未报告进程 PID；请手动停止桥接。' };
  }
  if (lockPid() !== before.pid) return { ok: false, error: 'QQ 桥接进程已变更，请重试。' };
  try { process.kill(before.pid); } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (!pidAlive(before.pid)) return { ok: true, stopped: true, message: '桥接已停止' };
  }
  return { ok: false, error: '进程没有在预期时间内退出' };
}

export async function restart(options = {}) {
  const stopped = await stop();
  if (!stopped.ok) return stopped;
  await new Promise((resolve) => setTimeout(resolve, 800));
  const started = await start(options);
  return { ...started, restarted: started.ok, stop: stopped };
}

export async function refreshConfig() {
  return callBridge('/api/status');
}

export function bridgeLogTail(lines = 80) {
  const files = [
    path.join(QQ_STATE_DIR, 'bridge.log'),
    path.join(QQ_STATE_DIR, 'bridge.log.1'),
  ];
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.split('\n').slice(-Math.max(1, Math.min(500, lines))).join('\n');
    } catch {}
  }
  return '';
}
