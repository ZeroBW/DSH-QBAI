#!/usr/bin/env node
/**
 * 把「刷B站」插件（dsh-bili-scroll）当天的日报接进 SurfCore 的 B站记忆，并推一条 QQ 私聊。
 *
 * 为什么不直接改 bili-memory-brief.md：
 *   那份简报是 bili-memory.js 每 10 分钟用 refresh() 从「账本」重建出来的，手写进去下一轮就被覆盖。
 *   真正的持久层是 roles/characters/<id>/bili/ 下的 scores.json / favorites.json / quota.json / whale-diary.md。
 *   所以这里写 scores.json（字段 bv/score/reason/at，见 src/bili-memory.js:281-293 的读取），
 *   再调桥接的 /api/bili/memory/refresh 让它立刻重建简报 —— 数据流只有一条，不会打架。
 *
 * 推送到 QQ 走桥接的 /api/notify/owner（管理员通知，只认控制台令牌，私聊发到 ownerQQ），
 * 不用 /api/send/private：那条要 agent token，而脚本没有会话上下文。
 *
 * 用法：
 *   node scripts/bili-daily-sync.mjs                 # 今天，写入 + 刷新 + 推送
 *   node scripts/bili-daily-sync.mjs --date 2026-11-24
 *   node scripts/bili-daily-sync.mjs --dry-run       # 只打印，不写不推
 *   node scripts/bili-daily-sync.mjs --no-push       # 写记忆但不推 QQ
 *
 * 退出码：0 正常（含"今天没日报"这种无事可做）；1 出错（会写进 bili-sync.log）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DSH_HOME, STATE_DIR as SURFCORE_DIR, QQ_CONFIG } from '../lib/paths.js';
import { parseReport } from '../tools/lib/bili-duty-report.mjs';

const BILI_DUTY_DIR = path.join(DSH_HOME, 'bili-duty');
const SYNC_LOG = path.join(SURFCORE_DIR, 'bili-sync.log');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const noPush = args.includes('--no-push');
const dateArgIndex = args.indexOf('--date');
const today = new Date().toLocaleDateString('sv-SE');
const date = dateArgIndex >= 0 && args[dateArgIndex + 1] ? args[dateArgIndex + 1] : today;

function logLine(text) {
  const line = `${new Date().toISOString()}  ${text}`;
  if (!dryRun) {
    try {
      fs.mkdirSync(SURFCORE_DIR, { recursive: true });
      fs.appendFileSync(SYNC_LOG, `${line}\n`, 'utf8');
    } catch {
      // 日志写不进去不能影响主流程；控制台那份照打。
    }
  }
  console.log(line);
}

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function atomicWriteJson(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 当前角色包目录（与 character-persona.js:27-30 的 CURRENT_FILE 同一处） */
function activeCharacterId() {
  const cur = readJson(path.join(SURFCORE_DIR, 'characters', 'current.json'), null);
  return String(cur?.id ?? '').trim();
}

function clampText(text, max) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 就保留原文 */ }
  return { ok: res.ok, status: res.status, json, text };
}

function bridgeSettings() {
  // 桥接控制台的鉴权用 QQBOT_ROOT/config.json 的 consoleToken ——
  // 注意它和 STATE_DIR/config.json 是两个文件（后者是插件的统一配置，桥接不读它）。
  // state/console-token 又是第三个值（48 字符），拿它调 /api/* 会 401，别混。
  const cfg = readJson(QQ_CONFIG, {}) ?? {};
  return {
    baseUrl: `http://127.0.0.1:${cfg.consolePort || 3100}`,
    token: String(cfg.consoleToken ?? '').trim(),
    ownerQQ: String(cfg.ownerQQ ?? '').trim(),
  };
}

async function main() {
  const reportFile = path.join(BILI_DUTY_DIR, 'out', `${date}.md`);
  if (!fs.existsSync(reportFile)) {
    logLine(`跳过：${date} 还没有日报（${reportFile}）`);
    return 0;
  }
  const picks = parseReport(fs.readFileSync(reportFile, 'utf8'));
  if (picks.length === 0) {
    logLine(`跳过：${date} 的日报里没有 ### BV 块`);
    return 0;
  }

  const charId = activeCharacterId();
  if (!charId) {
    logLine('失败：读不到 characters/current.json 里的当前角色 id');
    return 1;
  }
  const scoresFile = path.join(SURFCORE_DIR, 'characters', charId, 'bili', 'scores.json');
  const scores = readJson(scoresFile, {}) ?? {};
  const bucket = Array.isArray(scores[date]) ? scores[date] : [];
  const have = new Set(bucket.map((it) => String(it?.bv ?? '').trim()));

  const added = [];
  const repaired = [];
  for (const p of picks) {
    const score = /值得看|值得一看|必看/.test(p.tier) ? 16 : 12;
    const reason = clampText(p.why, 92);
    if (have.has(p.bv)) {
      // 早先写进去的空壳（只记了 bv、没有 title/reason）在简报里是隐形的：
      // bili-memory 的 collect 会跳过没有标题/理由的条目。解析器修好后按新解析补上。
      const old = bucket.find((it) => String(it?.bv ?? '').trim() === p.bv);
      if (old && !String(old.reason ?? '').trim() && reason) {
        old.score = Math.max(Number(old.score) || 0, score);
        old.reason = reason;
        old.at = new Date().toISOString();
        repaired.push(p.bv);
      }
      continue;
    }
    bucket.push({ bv: p.bv, score, reason, at: new Date().toISOString() });
    have.add(p.bv);
    added.push({ ...p, score, reason });
  }

  if (added.length === 0 && repaired.length === 0) {
    logLine(`无需写入：${date} 的 ${picks.length} 条日报此前已全部记过（scores.json 里已有）`);
    return 0;
  }
  if (repaired.length) logLine(`补齐 ${repaired.length} 条早先的空壳记录：${repaired.join('、')}`);

  scores[date] = bucket;
  if (dryRun) {
    logLine(`[dry-run] 会往 ${scoresFile} 追加 ${added.length} 条、补齐 ${repaired.length} 条：`);
    for (const a of added) console.log(`  - ${a.bv} 【${a.score}分】${a.title}：${a.reason}`);
    return 0;
  }
  if (added.length === 0) logLine(`只补齐了理由，没有新条目（角色 ${charId}）`);
  atomicWriteJson(scoresFile, scores);
  logLine(`已写入 ${added.length} 条到 ${scoresFile}（角色 ${charId}）`);

  const bridge = bridgeSettings();
  if (!bridge.token) {
    logLine('警告：config.json 里没有 consoleToken，跳过刷新简报与 QQ 推送');
    return 1;
  }
  const headers = { 'x-console-token': bridge.token };

  try {
    const r = await postJson(`${bridge.baseUrl}/api/bili/memory/refresh`, {}, headers);
    logLine(`刷新简报：${r.ok ? '成功' : `失败 HTTP ${r.status} ${clampText(r.text, 160)}`}`);
  } catch (error) {
    logLine(`刷新简报异常：${error?.message ?? error}`);
  }

  if (noPush) {
    logLine('按 --no-push 跳过 QQ 推送');
    return 0;
  }
  if (!bridge.ownerQQ) {
    logLine('警告：config.json 里没有 ownerQQ，跳过 QQ 推送');
    return 1;
  }

  const lines = added.map((a, i) => `${i + 1}. ${clampText(a.title, 46)}\n   ${a.reason}\n   https://www.bilibili.com/video/${a.bv}`);
  // 不要往通知正文里放本机绝对路径：src/sensitive.js:15 的 SENSITIVE_RE 第一条就是
  // `[A-Za-z]:[\\/]...`，`D:\AI` 会命中 NOTIFY_SENSITIVE 403。日报位置用相对描述就够。
  const message = `今天刷到并挑出来的（${added.length} 条）：\n\n${lines.join('\n\n')}\n\n（完整日报在 bili-duty/out/${date}.md）`;
  try {
    const r = await postJson(`${bridge.baseUrl}/api/notify/owner`, { title: 'B站日报', message }, headers);
    if (r.ok) {
      logLine(`QQ 推送成功（owner ${bridge.ownerQQ}，messageId ${r.json?.messageId ?? '?'}）`);
      return 0;
    }
    logLine(`QQ 推送失败 HTTP ${r.status}：${clampText(r.text, 200)}`);
    return 1;
  } catch (error) {
    logLine(`QQ 推送异常：${error?.message ?? error}`);
    return 1;
  }
}

// 用 exitCode 而不是 process.exit()：fetch 的 keep-alive 连接还开着时强退会触发
// `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`（bili-cookie-check.mjs 踩过同一个坑）。
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      logLine(`未捕获错误：${error?.stack ?? error}`);
      process.exitCode = 1;
    });
}

export { parseReport, clampText };
