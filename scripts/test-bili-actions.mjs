// B站 互动动作（bili-actions）的离线测试：不打真实接口，只钉住「配额」与「凭据解析」这两块
// 会静默出错的地方。真实点/收藏的端到端验证靠人工（会写她自己的账号）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-actions-'));
// dshHome() 用的是「探针」而不是死读环境变量（真实故障：DSH 拉 MCP 子进程时环境里没有
// DSH_HOME，导致工具说找不到凭据）。所以这里也要造出 DSH 目录的特征，否则它会把
// 测试"看穿"到机器上真实的 .dsh —— 那样测试就会真的去打 B站 接口。
fs.mkdirSync(path.join(tmpHome, 'profiles'), { recursive: true });
process.env.DSH_HOME = tmpHome;
// 常量导入前必须先设好 DSH_HOME：模块内部用 dshHome() 现算路径，不会缓存，
// 但为了不让测试依赖「调用时机」，这里先设再 import。
const mod = await import('../src/bili-actions.js');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
};

try {
  // 1) 没有凭据文件时必须给出可行动的失败，而不是抛异常
  const none = mod.loadCredential();
  ok(none.ok === false && none.code === 'bili.no-credential', '缺凭据 → 结构化失败', JSON.stringify(none));
  ok(typeof none.hint === 'string' && none.hint.length > 0, '缺凭据要带 hint（下一步怎么做）');

  // 2) 插件凭据优先于 surfcore 凭据
  const pluginDir = path.join(tmpHome, 'bili-duty');
  const surfDir = path.join(tmpHome, 'surfcore', 'bili');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(surfDir, { recursive: true });
  fs.writeFileSync(path.join(surfDir, 'credentials.json'), JSON.stringify({
    sessdata: 'SURF', bili_jct: 'jct-surf', buvid3: 'buvid-surf', mid: '111',
  }));
  fs.writeFileSync(path.join(pluginDir, 'bili_credential.json'), JSON.stringify({
    sessdata: 'PLUGIN', bili_jct: 'jct-plugin', buvid3: 'buvid-plugin', dedeuserid: '222',
  }));
  const cred = mod.loadCredential();
  ok(cred.ok === true && cred.cred.sessdata === 'PLUGIN', '插件凭据优先（扫码登录那份最新）', JSON.stringify(cred));
  ok(cred.cred.mid === '222', 'dedeuserid 要映射成 mid');

  // 3) 字段不全的凭据要被跳过，而不是当成有效
  fs.writeFileSync(path.join(pluginDir, 'bili_credential.json'), JSON.stringify({ sessdata: 'X' }));
  const fallback = mod.loadCredential();
  ok(fallback.ok === true && fallback.cred.sessdata === 'SURF', '字段不全的插件凭据要回退到 surfcore 那份');

  // 4) 配额：未用满 → 放行；用满 → 拒绝并带 hint
  const q1 = mod.reserveQuota('coin', 1);
  ok(q1.ok === true, '空配额放行', JSON.stringify(q1));
  // coin 默认上限 3，手工把额度写满
  fs.mkdirSync(path.dirname(mod.quotaFile()), { recursive: true });
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  fs.writeFileSync(mod.quotaFile(), JSON.stringify({ day, used: { coin: 3 } }));
  const q2 = mod.reserveQuota('coin', 1);
  ok(q2.ok === false && q2.code === 'bili.quota-exceeded', '超额要拒绝', JSON.stringify(q2));
  ok(q2.hint.length > 0, '超额要带 hint');

  // 5) 跨天要清零（否则第二天永远被拒）
  fs.writeFileSync(mod.quotaFile(), JSON.stringify({ day: '2000-01-01', used: { coin: 99 } }));
  const q3 = mod.reserveQuota('coin', 1);
  ok(q3.ok === true, '跨天自动清零', JSON.stringify(q3));

  // 6) limits.coin = 0 视为「关闭该动作」
  fs.writeFileSync(mod.quotaFile(), JSON.stringify({ day, used: {}, limits: { coin: 0 } }));
  const q4 = mod.reserveQuota('coin', 1);
  ok(q4.ok === false && q4.code === 'bili.quota-disabled', 'limits 置 0 → 明确禁用而不是超额', JSON.stringify(q4));

  // 6b) 设置页写的 actions.limits 优先于配额文件里的 limits（界面改完必须立刻生效，
  //     否则用户改完还得去手删文件，是最气人的那种"改了没反应"）
  fs.mkdirSync(path.join(tmpHome, 'surfcore'), { recursive: true });
  fs.writeFileSync(mod.biliConfigFile(), JSON.stringify({ actions: { limits: { coin: 5 } } }));
  const merged = mod.quotaLimits();
  ok(merged.coin === 5, '设置页 actions.limits 覆盖配额文件 limits', JSON.stringify(merged));
  ok(merged.like === 60 && merged.fav === 30 && merged.triple === 5, '没在界面填的项仍走默认值', JSON.stringify(merged));
  fs.writeFileSync(mod.quotaFile(), JSON.stringify({ day, used: { coin: 4 } }));
  const q6 = mod.reserveQuota('coin', 1);
  ok(q6.ok === true, '上限提到 5 后第 5 次仍放行', JSON.stringify(q6));

  // 6c) snapshot 必须回真实上限（旧实现固定回 DEFAULT_QUOTA，界面会把「已调过」显示成没调）
  const snap = mod.quotaSnapshot();
  ok(snap.limits.coin === 5 && snap.used.coin === 4 && snap.remaining.coin === 1, 'snapshot 含真实上限与剩余次数', JSON.stringify(snap));

  // 7) 用替身核对视频接口与配额，不接触真实账号。
  const originalFetch = globalThis.fetch;
  const calls = [];
  let apiCode = 0;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, method: options.method, body: new URLSearchParams(options.body) });
    return Response.json({ code: apiCode });
  };
  try {
    const bv = 'BV1FTs867EDG';
    const setLikeLimit = (limit) => fs.writeFileSync(mod.biliConfigFile(), JSON.stringify({ actions: { limits: { like: limit } } }));
    setLikeLimit(1);
    fs.writeFileSync(mod.quotaFile(), JSON.stringify({ day, used: {} }));
    apiCode = 65006;
    const duplicate = await mod.likeVideo(bv);
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, 'bili.like-duplicate');
    assert.ok(duplicate.hint);
    assert.equal(mod.quotaSnapshot().used.like, undefined);

    apiCode = 0;
    assert.equal((await mod.likeVideo(bv)).liked, true);
    assert.equal(mod.quotaSnapshot().used.like, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://api.bilibili.com/x/web-interface/archive/like');
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(Object.fromEntries(calls[1].body), { bvid: bv, like: '1', csrf: 'jct-surf' });
    const exhausted = await mod.likeVideo(bv);
    assert.equal(exhausted.code, 'bili.quota-exceeded');
    assert.ok(exhausted.hint);
    setLikeLimit(0);
    for (const result of [await mod.likeVideo(bv), await mod.coinVideo(bv, { alsoLike: true })]) {
      assert.equal(result.ok, false);
      assert.equal(result.code, 'bili.quota-disabled');
      assert.ok(result.hint);
    }
    assert.equal(calls.length, 2);
    assert.equal((await mod.likeVideo(bv, { undo: true })).liked, false);
    assert.equal(calls[2].url, calls[1].url);
    assert.equal(calls[2].body.get('like'), '2');
    assert.equal(mod.quotaSnapshot().used.like, 1);
    setLikeLimit(2);
    assert.equal((await mod.coinVideo(bv, { alsoLike: true })).ok, true);
    assert.equal(calls[3].body.get('select_like'), '1');
    assert.equal(mod.quotaSnapshot().used.like, 2);
    assert.equal((await mod.coinVideo(bv)).ok, true);
    assert.equal(calls[4].body.get('select_like'), '0');
    assert.equal(mod.quotaSnapshot().used.like, 2);
    console.log('✅ 视频点赞/取消、配额与投币附带点赞');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 8) 未登录时动作要返回结构化失败（这里没有真网络，只验证不抛异常）
  fs.rmSync(path.join(tmpHome, 'bili-duty'), { recursive: true, force: true });
  fs.rmSync(path.join(tmpHome, 'surfcore'), { recursive: true, force: true });
  const like = await mod.likeVideo('BV1FTs867EDG');
  ok(like.ok === false && like.code === 'bili.no-credential', '缺凭据时点赞不抛异常', JSON.stringify(like));
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n✅ bili-actions 通过');
