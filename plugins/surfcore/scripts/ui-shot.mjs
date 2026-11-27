// 设置页截图 + 布局体检：起一个 headless Edge，用 CDP 打开 DSH 的 Web GUI，
// 点进「设置 → SurfCore → B站」，量一下「互动配额」卡片里几个输入框有没有互相压住。
//
// 用法：node scripts/ui-shot.mjs
//   DSH_URL  指定 GUI 地址（默认自动探测）；端口会漂移，探不到就设这个
//   UI_SHOT  输出图片路径（默认 <插件目录>/docs/ui-shot.png）
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { discoverDshBaseUrl } from '../../../src/dsh-port.js';
import { discoverDshSessionCookie } from '../../../src/dsh-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.UI_SHOT || path.join(HERE, '..', 'docs', 'ui-shot.png');
const PORT = Number(process.env.UI_CDP_PORT || 9225);
const PROFILE = path.join(process.env.TEMP || '.', `dsh-ui-shot-${Date.now()}`);
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function edgePath() {
  for (const candidate of EDGE_CANDIDATES) if (fs.existsSync(candidate)) return candidate;
  return EDGE_CANDIDATES[0];
}

async function waitJsonList(port, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) return await res.json();
    } catch {}
    await sleep(250);
  }
  throw new Error(`Edge 调试端口 ${port} 没起来`);
}

function makeSend(ws) {
  let seq = 0;
  return (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = (seq += 1);
      const onMessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        ws.removeEventListener('message', onMessage);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      };
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({ id, method, params }));
    });
}

const edge = spawn(edgePath(), [
  '--headless=new',
  '--disable-gpu',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--no-first-run',
  '--window-size=1440,1000',
  'about:blank',
], { stdio: 'ignore' });

try {
  const targets = await waitJsonList(PORT);
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('没找到可用的页面 target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));

  const send = makeSend(ws);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return result?.result?.value;
  };

  const baseUrl = process.env.DSH_URL || (await discoverDshBaseUrl());
  console.log('base url:', baseUrl);
  // 端口会漂移：探测到的地址不一定是当前在跑的那个，所以显式带上会话凭据。
  // discoverDshSessionCookie 返回的是完整的浏览器 Cookie 头（可能含多个 name=value），
  // 拆开逐个下发；整串直接塞进 setCookie 的 value 会被判成非法 cookie 而静默丢弃，
  // 表现就是打开页面只有一句 "dsh web authentication required"。
  const cookieHeader = discoverDshSessionCookie(baseUrl);
  const pairs = String(cookieHeader || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const at = s.indexOf('=');
      return at > 0 ? { name: s.slice(0, at), value: s.slice(at + 1) } : null;
    })
    .filter(Boolean);
  for (const pair of pairs) await send('Network.setCookie', { ...pair, url: baseUrl });
  console.log('cookies set:', pairs.map((p) => p.name).join(',') || '(none)');

  await send('Page.navigate', { url: baseUrl });
  await sleep(3500);

  const pageText = String(await evaluate('document.body.innerText.slice(0, 160)') ?? '');
  console.log('page text:', pageText.replace(/\s+/g, ' ').slice(0, 160));
  if (/authentication required/i.test(pageText)) {
    console.error('页面要求鉴权：会话 cookie 没带进去，后续点击都会是 not found。检查 discoverDshSessionCookie 的返回。');
  }

  console.log('entry candidates:', JSON.stringify(await evaluate(`(() => {
    const list = [];
    for (const el of document.querySelectorAll('button,[role="button"],a,[aria-label]')) {
      if (el.offsetParent === null) continue;
      const aria = el.getAttribute('aria-label') || '';
      const txt = (el.innerText || '').trim().slice(0, 14);
      if (aria || txt) list.push({ tag: el.tagName, aria, txt });
      if (list.length >= 40) break;
    }
    return list;
  })()`))?.slice(0, 1200));

  console.log('account menu:', await evaluate(`(() => {
    const el = document.querySelector('[aria-label="账号菜单"]') || document.querySelector('[aria-label="Account menu"]');
    if (!el) return 'not found';
    el.click();
    return 'clicked';
  })()`));
  await sleep(1000);

  console.log('settings:', await evaluate(`(() => {
    const exact = new Set(['设置', 'Settings']);
    const nodes = [...document.querySelectorAll('button,a,li,[role="menuitem"],[role="button"],span,div')];
    for (const el of nodes) {
      if (el.offsetParent === null) continue;
      const text = (el.innerText || '').trim();
      const aria = el.getAttribute('aria-label') || '';
      if (!exact.has(text) && !exact.has(aria)) continue;
      el.click();
      return 'clicked: ' + el.tagName + '/' + (text || aria);
    }
    return 'not found';
  })()`));
  await sleep(2500);

  console.log('settings sections:', JSON.stringify(await evaluate(`(() => {
    const list = [];
    for (const el of document.querySelectorAll('button,[role="button"],a,li,span,div')) {
      if (el.offsetParent === null) continue;
      const text = (el.innerText || '').trim();
      if (!text || text.length > 24) continue;
      if (/SurfCore|插件|Plugins/i.test(text)) list.push(text);
      if (list.length >= 12) break;
    }
    return [...new Set(list)];
  })()`)));

  console.log('section:', await evaluate(`(() => {
    const want = ['SurfCore', '插件'];
    for (const name of want) {
      const nodes = [...document.querySelectorAll('button,a,li,[role="menuitem"],[role="button"],span,div')];
      for (const el of nodes) {
        if (el.offsetParent === null) continue;
        const text = (el.innerText || '').trim();
        if (text !== name) continue;
        const target = el.closest('button,a,li,[role="menuitem"],[role="button"]') || el;
        target.click();
        return 'clicked: ' + name;
      }
    }
    return 'not found';
  })()`));
  await sleep(3000);

  console.log('bili tab:', await evaluate(`(() => {
    // 设置窗口里挂着好几个插件面板，名字叫「B站」的 tab 不止一个，而且 SurfCore 标题不一定在页面上
    // （弹窗可以滚）。这里直接挑「底边贴着设置内容区顶线」且 x 在内容区内的那个 tab，判据只看几何。
    const items = [];
    for (const el of document.querySelectorAll('*')) {
      if (el.children.length !== 0) continue;
      if ((el.textContent || '').trim() !== 'B站') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      items.push({ el, r });
    }
    if (!items.length) return 'no tab';
    // 最上方的那个 tab 行就是正在显示的设置面板的标签栏。
    items.sort((a, b) => a.r.top - b.r.top);
    const top = items[0].r.top;
    const row = items.filter((it) => Math.abs(it.r.top - top) < 6);
    const target = row.find((it) => /B站/.test(it.el.textContent));
    (target.el.closest('button,[role="tab"],[role="button"]') || target.el).click();
    return 'clicked y=' + Math.round(top) + ' x=' + Math.round(target.r.left) + ' count=' + items.length;
  })()`));
  await sleep(2000);

  console.log('quota card:', await evaluate(`(() => {
    // 要截的是「互动配额」卡片本身：页面里出现这个名字后，把每一层可滚动祖先都滚到卡片可见为止。
    const leaf = [...document.querySelectorAll('*')].find((e) => e.children.length === 0
      && (e.textContent || '').includes('互动配额'));
    if (!leaf) return 'not found';
    let box = leaf.parentElement;
    while (box) {
      if (box.scrollHeight > box.clientHeight + 20) {
        const leafTop = leaf.getBoundingClientRect().top - box.getBoundingClientRect().top;
        box.scrollTop = box.scrollTop + leafTop - 120;
      }
      box = box.parentElement;
    }
    return 'scrolled';
  })()`));
  await sleep(900);

  const geometry = await evaluate(`(() => {
    const leaf = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && (e.textContent || '').includes('互动配额'));
    if (!leaf) return null;
    let card = leaf;
    while (card && !(card.classList && card.classList.contains('qbw-card'))) card = card.parentElement;
    if (!card) return null;
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width) };
    };
    const inputs = [...card.querySelectorAll('input[type=number]')].map(rect);
    let overlap = false;
    for (let i = 0; i < inputs.length; i += 1) {
      for (let j = i + 1; j < inputs.length; j += 1) {
        const a = inputs[i]; const b = inputs[j];
        if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) overlap = true;
      }
    }
    return { cardWidth: rect(card).w, count: inputs.length, inputs, overlap };
  })()`);
  console.log('quota geometry:', JSON.stringify(geometry));

  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log('screenshot:', OUT, fs.statSync(OUT).size);

  ws.close();
} finally {
  try { edge.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
}
