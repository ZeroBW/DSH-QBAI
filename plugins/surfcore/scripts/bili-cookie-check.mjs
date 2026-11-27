// B站 cookie 校验小工具：粘贴一整串浏览器 cookie，当场判断能不能用。
// 用法（二选一）：
//   1) node scripts/bili-cookie-check.mjs              交互式，会提示你粘贴
//   2) node scripts/bili-cookie-check.mjs "cookie串"   直接传参
// 它只在你本机跑，把结果打印给你看，不会上传、不会写盘。

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WANTED = ['SESSDATA', 'bili_jct', 'buvid3', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];

function parseCookie(raw) {
  const out = {};
  for (const piece of String(raw).split(';')) {
    const idx = piece.indexOf('=');
    if (idx === -1) continue;
    const k = piece.slice(0, idx).trim();
    const v = piece.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

// 用 stdin 同步读一行：避免 top-level await 在管道输入下提前结算。
function readStdinLine() {
  try {
    const fs = require('node:fs');
    const buf = Buffer.alloc(65536);
    let line = '';
    let n;
    while ((n = fs.readSync(0, buf, 0, buf.length, null)) > 0) {
      line += buf.toString('utf8', 0, n);
      const nl = line.indexOf('\n');
      if (nl !== -1) return line.slice(0, nl).replace(/\r$/, '');
    }
    return line.replace(/\r$/, '');
  } catch {
    return '';
  }
}

async function main() {
  let raw = process.argv[2] ?? '';
  if (!raw) {
    console.log('把浏览器里复制的整串 cookie 粘进来（一行，回车结束）：');
    console.log('  形如：SESSDATA=xxx; bili_jct=xxx; buvid3=xxx; DedeUserID=xxx');
    console.log('');
    process.stdout.write('> ');
    raw = readStdinLine();
    process.stdout.write('\n');
  }

  if (!raw.trim()) {
    console.log('没收到内容，退出。');
    process.exit(1);
  }

  const jar = parseCookie(raw);
  console.log('');
  console.log('=== 摘出来的字段 ===');
  for (const k of WANTED) {
    const v = jar[k];
    if (v === undefined) console.log(`  ${k.padEnd(18)} 缺失`);
    else console.log(`  ${k.padEnd(18)} 有，长度 ${v.length}`);
  }

  const missing = WANTED.filter((k) => jar[k] === undefined);
  if (missing.length) {
    console.log('');
    console.log(`注意：少了 ${missing.join(', ')}，可能复制不完整。`);
  }

  const sd = jar.SESSDATA;
  if (sd) {
    // SESSDATA 里的逗号是 URL 编码过的（%2C），先解码再切段，否则永远只有 1 段。
    const decoded = decodeURIComponent(sd);
    const segs = decoded.split(',');
    console.log('');
    console.log('=== SESSDATA 结构 ===');
    console.log(`  段数 ${segs.length}（正常是 3）`);
    console.log(`  各段长度 ${segs.map((s) => s.length).join(' / ')}`);
    if (segs.length !== 3) console.log('  ⚠ 段数不对，基本可以确定复制错了');
    if (/["'\s]/.test(sd)) console.log('  ⚠ 含引号或空格，粘贴时带进来了');

    const exp = Number(segs[1]);
    if (Number.isFinite(exp) && exp > 0) {
      const d = new Date(exp * 1000);
      console.log(`  过期时间 ${d.toISOString().slice(0, 10)}（${exp * 1000 > Date.now() ? '还没过期' : '已过期'}）`);
    }
  }

  console.log('');
  console.log('=== 拿去问 B站：这个 cookie 算登录了吗 ===');

  const cookie = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  const H = { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie };

  // nav 在本机常因风控返回 -101，即使登录态是好的，所以不能只看它。
  // 补一条「必须登录才能查」的接口做交叉验证：收藏列表属于账号私有数据。
  let navJson = null;
  let favOk = false;
  try {
    navJson = await (await fetch('https://api.bilibili.com/x/web-interface/nav', { headers: H })).json();
    console.log(`  nav.code=${navJson.code}  message=${navJson.message}`);
  } catch (e) {
    console.log(`  nav 请求失败：${e.message}`);
  }

  if (navJson?.code === 0 && navJson.data?.isLogin) {
    console.log(`  ✓ 登录成功：${navJson.data.uname}（mid=${navJson.data.mid}）`);
  } else {
    try {
      const r2 = await fetch('https://api.bilibili.com/x/v3/fav/resource/list?media_id=1&ps=5', { headers: H });
      const j2 = await r2.json();
      favOk = j2.code === 0;
      console.log(`  交叉验证（收藏接口）：code=${j2.code}  message=${j2.message}`);
    } catch (e) {
      console.log(`  交叉验证请求失败：${e.message}`);
    }

    if (favOk) {
      console.log('  ✓ nav 虽然说未登录，但需要登录的私有接口通了 → 登录态其实是好的，是 nav 被风控降级了');
    } else {
      console.log('  ✗ 两个接口都不认。可能是：cookie 已失效 / 复制到了旧标签页的值 / 复制时漏了字段');
      console.log('    建议：浏览器里先退出再重新登录，然后在同一个标签页里复制');
    }
  }

  console.log('');
  console.log('=== 顺带查风控（跟 cookie 无关）===');
  try {
    const r3 = await fetch(
      'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=' + (jar.DedeUserID || '1'),
      { headers: { 'user-agent': UA, referer: 'https://space.bilibili.com/' } },
    );
    console.log(
      `  动态接口 HTTP ${r3.status}${r3.status === 412 ? '（本机 IP 被风控，光换 cookie 没用）' : ''}`,
    );
  } catch (e) {
    console.log(`  动态接口请求失败：${e.message}`);
  }
}

main();
