// Exercise installed DSH assembly and the host entry points in a fresh trial profile.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { runDsh } from './dsh-command.mjs';

function output(label, result) {
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed (${result.status}): ${result.stderr.trim()}`);
  return result.stdout;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const close = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

/** Serve synthetic OneBot traffic on two private loopback ports until closed. */
export async function createOneBotFixture() {
  const { WebSocketServer } = createRequire(import.meta.resolve('@snowluma/sdk'))('ws');
  const login = { user_id: 10001, nickname: 'Trial fixture' };
  const status = { online: true, good: true };
  const reply = (data) => ({ status: 'ok', retcode: 0, data });
  const http = createServer((req, res) => {
    if (req.url !== '/get_status' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply(status)));
  });
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let sawWsLogin = false;
  ws.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { action, echo } = JSON.parse(String(raw));
      if (action === 'get_login_info') sawWsLogin = true;
      const response = action === 'get_login_info' ? reply(login)
        : { status: 'failed', retcode: 1404, wording: 'Fixture serves get_login_info only' };
      socket.send(JSON.stringify({ ...response, echo }));
    });
  });
  const ports = await Promise.allSettled([
    new Promise((resolve, reject) => ws.once('error', reject).once('listening', () => resolve(ws.address().port))),
    listen(http),
  ]);
  const [wsResult, httpResult] = ports;
  const stop = async () => {
    for (const socket of ws.clients) socket.terminate();
    await Promise.all([
      ...(wsResult.status === 'fulfilled' ? [close(ws)] : []),
      ...(httpResult.status === 'fulfilled' ? [close(http)] : []),
    ]);
  };
  if (wsResult.status === 'rejected' || httpResult.status === 'rejected') {
    await stop();
    throw wsResult.status === 'rejected' ? wsResult.reason : httpResult.reason;
  }
  return {
    wsPort: wsResult.value,
    httpPort: httpResult.value,
    sawWsLogin: () => sawWsLogin,
    close: stop,
  };
}

async function checkBridge(bridge, exec, config, fixture) {
  const child = spawn(process.execPath, [join(bridge, 'src', 'bridge.js')], {
    env: exec.env, cwd: bridge, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let failure;
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => { logs = (logs + chunk).slice(-4000); });
  }
  const done = new Promise((resolve) => {
    child.once('error', (error) => { failure = error.message; });
    child.once('close', (code, signal) => {
      failure ??= `Bridge exited (${signal ?? code})`;
      resolve();
    });
  });
  try {
    const base = `http://127.0.0.1:${config.consolePort}`;
    const tokenPath = join(bridge, 'state', 'console-token');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !failure) {
      if (existsSync(tokenPath)) {
        const token = readFileSync(tokenPath, 'utf8').trim();
        const response = await fetch(`${base}/api/status`, {
          headers: { 'x-console-token': token }, signal: AbortSignal.timeout(1000),
        }).catch(() => null);
        if (response?.ok) {
          const data = await response.json();
          assert.equal(resolve(data.root), resolve(bridge));
          assert.equal(data.dshBaseUrl, config.dsh.baseUrl);
          assert.deepEqual(data.allowGroups, []);
          assert.deepEqual(data.allowPrivate, []);
          if (data.snowluma.connected && data.snowluma.accountOnline && data.snowluma.good === true && fixture.sawWsLogin()) {
            const page = await fetch(base, {
              headers: { 'x-console-token': token }, signal: AbortSignal.timeout(1000),
            });
            assert.equal(page.status, 200);
            assert.match(await page.text(), /<!doctype html>/i);
            console.log('Staged QQ bridge served its authenticated status and connected to both synthetic OneBot endpoints.');
            return;
          }
        } else if (response) await response.body?.cancel();
      }
      await delay(200);
    }
    throw new Error(`${failure ?? 'Bridge readiness timed out'}\n${logs.trim()}`);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try {
      await done;
    } finally {
      clearTimeout(force);
    }
  }
}

/** Verify installed DSH assembly and exercise the staged bridge against synthetic OneBot. */
export async function checkIsolatedInstall(home, bridge, exec, fixture) {
  const readJson = (...segments) => JSON.parse(readFileSync(join(...segments), 'utf8'));
  const hub = readJson(home, 'surfcore', 'config.json');
  assert.deepEqual(hub.platforms.start, { qq: false, bili: false });
  assert.equal(hub.bridge.autoStart, false);
  const qq = readJson(bridge, 'config.json');
  assert.equal(qq.snowluma.allowLaunch, false);
  assert.equal(qq.snowluma.followDiscoveredEndpoint, false);
  assert.equal(qq.snowluma.accessToken, '');
  assert.equal(qq.snowluma.wsUrl, `ws://127.0.0.1:${fixture.wsPort}`);
  assert.equal(qq.snowluma.httpUrl, `http://127.0.0.1:${fixture.httpPort}`);
  assert.equal(qq.dsh.authToken, '');
  assert.equal(qq.biliBridge.enabled, false);
  const bili = readJson(home, 'bili-duty', 'config.json');
  assert.equal(bili.dmMode, 'off');
  assert.equal(bili.dmWatch, false);
  assert.equal(bili.peakValley, false);
  assert.ok(!existsSync(join(home, 'bili-duty', 'bili_credential.json')));
  assert.ok(!existsSync(join(home, 'surfcore', 'bili', 'credentials.json')));
  const dump = output('DSH config dump', runDsh(['--profile', 'web', '--dump-config'], exec));
  const rows = yaml.load(dump, { schema: yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar' })) });
  for (const [id, name] of [
    ['dsh-social-hub', 'dsh-social-hub'], ['bili-scroll', 'dsh-social-hub-bili'],
    ['modlens', 'dsh-social-hub-vision'],
    ...['snowluma', 'snowluma-host', 'web-search-safe', 'bili-actions'].map((id) => [`mcp-${id}`, '@deepseek-ai/dsh-mcp-client']),
  ]) {
    const matches = rows.filter((row) => row.id === id);
    assert.equal(matches.length, 1, `Expected one ${id} entry`);
    assert.equal(matches[0].name, name);
    if (id.startsWith('mcp-')) {
      assert.equal(matches[0].config.env.DSH_HOME, home);
      assert.equal(resolve(matches[0].config.args[0], '..'), join(bridge, 'src'));
    }
  }
  assert.equal(rows.filter((row) => row.id === 'qq-mode').length, 1);
  const legacy = ['surfcore', 'dsh-bili-scroll', '@liustack/modlens'];
  assert.ok(rows.every((row) => !legacy.includes(row.name)));
  output('Social Hub host imports', spawnSync(process.execPath, ['--input-type=module', '-e', `
    for (const name of ['dsh-social-hub', 'dsh-social-hub-bili', 'dsh-social-hub-vision']) {
      const entry = await import(name);
      if (typeof entry.apply !== 'function') throw new Error('Missing host entry: ' + name);
    }
  `], { ...exec, cwd: join(home, 'profiles', 'web') }));
  console.log('Isolated DSH install resolved three bundled entries, qq-mode and four MCP services.');
  await checkBridge(bridge, exec, qq, fixture);
  const after = readJson(bridge, 'config.json');
  assert.equal(after.dsh.baseUrl, qq.dsh.baseUrl);
  assert.deepEqual(after.snowluma, qq.snowluma);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const launcher = fileURLToPath(new URL('./social-hub-trial.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [launcher, '--check'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
