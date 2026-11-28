/**
 * 桥接状态映射回归：`dshReady` 必须原样透出。
 *
 * 背景（真发生过）：`status()` 从 `/api/status` 里挑了 root/dshBaseUrl/mode/… 却漏了
 * `dshReady`，而启动完成弹窗的判据是 `bridge.dshReady === true`，于是判据恒为
 * undefined —— 弹窗永远等满 180 秒，再误报「DSH 已打开，但桥接还在鉴权/等待连接」。
 * 这种「字段漏传」不会报错、不会崩，只会在用户面前显示错误结论，必须有断言钉住。
 */
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'social-hub-bridge-test-'));
const root = fs.realpathSync(fixtureRoot);
fs.mkdirSync(path.join(root, 'src'));
fs.writeFileSync(path.join(root, 'src', 'bridge.js'), 'process.exit(42);\n');
fs.mkdirSync(path.join(root, 'state'));
fs.writeFileSync(path.join(root, 'state', 'bridge.lock'), String(process.pid));
process.env.DSH_SOCIAL_HUB_BRIDGE_ROOT = root;
process.env.DSH_HOME = path.join(root, 'dsh');
delete process.env.DSH_SOCIAL_HUB_TRIAL;
const { callBridge, mapStatusPayload, status, start, stop, restart } = await import('../lib/bridge.js');

// 1) 桥接已就绪：dshReady 必须透出，且字段形状与设置页/弹窗约定一致。
const ready = mapStatusPayload(
  {
    dshReady: true,
    dshBaseUrl: 'http://127.0.0.1:42212',
    mode: 'reserved2',
    root: 'D:\\deepseekwork\\surfcore',
    snowluma: { connected: true, accountOnline: true, good: true },
    activity: '第一行\n第二行',
  },
  { port: 3100, pid: 123 },
);
assert.equal(ready.dshReady, true, 'dshReady 必须原样透出（漏传就是 180 秒误报）');
assert.equal(ready.ok, true);
assert.equal(ready.running, true);
assert.equal(ready.port, 3100);
assert.equal(ready.pid, 123);
assert.equal(ready.dshBaseUrl, 'http://127.0.0.1:42212');
assert.equal(ready.mode, 'reserved2');
assert.equal(ready.snowluma.connected, true);
assert.equal(ready.activityTail, '第一行\n第二行');

// 2) 启动弹窗的判据（lib/index.js allReady 的同一份逻辑）必须能通过。
const allReady = (bridge, schedulerRunning) => Boolean(
  bridge?.running
  && bridge?.ok !== false
  && bridge?.dshReady === true
  && schedulerRunning
  && bridge?.snowluma?.connected === true
  && bridge?.snowluma?.accountOnline === true,
);
assert.equal(allReady(ready, true), true, '已就绪的桥接必须能通过启动检查');
assert.equal(allReady(ready, false), false, 'B站生物钟没起来不算就绪');
assert.equal(allReady(mapStatusPayload({ dshReady: false }), true), false);

// 3) 只有布尔 true 才算就绪：字符串/数字不能蒙混过关。
assert.equal(mapStatusPayload({ dshReady: 'true' }).dshReady, false);
assert.equal(mapStatusPayload({ dshReady: 1 }).dshReady, false);

// 4) 空响应/缺字段时的兜底形状（不能抛，也不能把 undefined 漏出去）。
const empty = mapStatusPayload();
assert.equal(empty.dshReady, false);
assert.equal(empty.dshBaseUrl, null);
assert.equal(empty.mode, null);
assert.equal(empty.snowluma, null);
assert.equal(empty.root, null);
assert.equal(empty.activityTail, '');

// 4b) 对话收尾汇总必须原样透出：设置页卡片读 bridge.closure。
// 漏传不会报错，只会让卡片永远显示「还没有收过尾」——和 dshReady 同一类字段漏传事故。
const withClosure = mapStatusPayload({
  dshReady: true,
  closure: { enabled: true, active: { key: 'private:123', summary: '聊到扯平' }, recentlyClosed: [] },
});
assert.equal(withClosure.closure?.enabled, true);
assert.equal(withClosure.closure?.active?.key, 'private:123');
assert.equal(mapStatusPayload({}).closure, null);

const token = 'fixture-console-token';
const id = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
const challenge = { ok: false, error: '未授权：请提供控制台访问令牌' };
const payload = { root, mode: 'reserved2', dshReady: false, pid: process.pid };
const config = (port, consoleToken = token) => {
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ consolePort: port, consoleToken }));
};
const json = (res, status, data, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
};
async function withServer(server, test) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  config(port);
  try {
    await test(port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
  return port;
}

try {
  const freedPort = await withServer(net.createServer(), async () => {
    const result = await status();
    assert.equal(result.running, false);
    assert.equal(result.portOpen, true);
    assert.equal(result.portOccupied, true);
    assert.equal(result.code, 'BRIDGE_PORT_OCCUPIED');
    assert.equal(result.pid, null);
  });
  config(freedPort);
  assert.equal((await status()).code, 'BRIDGE_NOT_RUNNING');

  let credentialRequests = 0;
  await withServer(http.createServer((req, res) => {
    if (req.headers['x-console-token']) credentialRequests++;
    json(res, 200, payload);
  }), async () => {
    assert.equal((await start()).code, 'BRIDGE_PORT_OCCUPIED');
    assert.equal((await stop()).code, 'BRIDGE_PORT_OCCUPIED');
    assert.equal((await restart()).code, 'BRIDGE_PORT_OCCUPIED');
    assert.equal((await callBridge('/api/bili/share-now', { method: 'POST' })).code, 'BRIDGE_PORT_OCCUPIED');
    assert.equal(credentialRequests, 0);
  });

  let seen;
  await withServer(http.createServer(async (req, res) => {
    const headers = { 'x-dsh-social-hub-bridge': id };
    const nonce = req.headers['x-dsh-social-hub-nonce'];
    if (nonce) headers['x-dsh-social-hub-proof'] = createHmac('sha256', token).update(`${id}:${nonce}`).digest('hex');
    if (!req.headers['x-console-token']) return json(res, 401, challenge, headers);
    credentialRequests++;
    assert.equal(req.headers['x-console-token'], token);
    if (req.url === '/api/status') return json(res, 200, payload, headers);
    let body = '';
    for await (const chunk of req) body += chunk;
    seen = { headers: req.headers, body };
    json(res, 200, { ok: true }, headers);
  }), async (port) => {
    config(port, 'wrong-console-token');
    const failed = await status();
    assert.equal(failed.code, 'BRIDGE_AUTH_FAILED');
    assert.equal(failed.portOccupied, false);
    assert.equal(failed.running, false);
    assert.equal(credentialRequests, 0);
    fs.writeFileSync(path.join(root, 'state', 'console-token'), token);
    config(port, 'too-short');
    const running = await status();
    assert.equal(running.running, true);
    assert.equal(running.dshReady, false);
    assert.equal(running.pid, process.pid);
    assert.equal('token' in running, false);
    assert.equal((await start()).already, true);
    assert.equal((await callBridge('/api/status')).data.root, root);
    assert.equal((await callBridge('/api/bili/share-now', { method: 'POST' })).ok, true);
    assert.equal(seen.headers['content-type'], 'application/json');
    assert.equal(seen.body, '{}');
    assert.equal((await callBridge('/api/example')).ok, true);
    assert.equal(seen.headers['content-type'], undefined);
    assert.equal(seen.body, '');
  });

  let responseRoot = root;
  await withServer(http.createServer((req, res) => {
    if (!req.headers['x-console-token']) return json(res, 401, challenge);
    return json(res, 200, { ...payload, root: responseRoot });
  }), async () => {
    assert.equal((await status()).running, true);
    responseRoot = path.dirname(root);
    assert.equal((await status()).code, 'BRIDGE_PORT_OCCUPIED');
  });

  const trialPort = await withServer(net.createServer(), async () => {});
  config(trialPort);
  fs.writeFileSync(path.join(root, 'src', 'bridge.js'), `
    const http = require('node:http');
    const fs = require('node:fs');
    const { createHmac } = require('node:crypto');
    const token = ${JSON.stringify(token)};
    const id = ${JSON.stringify(id)};
    const root = ${JSON.stringify(root)};
    fs.writeFileSync('state/bridge.lock', String(process.pid));
    http.createServer((req, res) => {
      const headers = { 'x-dsh-social-hub-bridge': id };
      const nonce = req.headers['x-dsh-social-hub-nonce'];
      if (nonce) headers['x-dsh-social-hub-proof'] = createHmac('sha256', token).update(id + ':' + nonce).digest('hex');
      const ok = req.headers['x-console-token'] === token;
      res.writeHead(ok ? 200 : 401, headers);
      res.end(JSON.stringify(ok ? { root, mode: 'reserved2', dshReady: true, pid: process.pid } : ${JSON.stringify(challenge)}));
    }).listen(${trialPort}, '127.0.0.1');
  `);
  process.env.DSH_SOCIAL_HUB_TRIAL = '1';
  const trial = await import('../lib/bridge.js?isolated-trial');
  try {
    const launch = await trial.start();
    assert.equal(launch.ok, true, JSON.stringify(launch));
    const running = await trial.status();
    assert.equal(running.running, true);
    assert.notEqual(running.pid, process.pid);
    assert.equal(await trial.disposeTrialBridge(), true);
    assert.equal(trial.pidAlive(running.pid), false);
    assert.equal((await trial.status()).code, 'BRIDGE_NOT_RUNNING');
    assert.equal((await trial.start()).ok, false);
  } finally {
    await trial.disposeTrialBridge();
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('bridge-status tests OK');
