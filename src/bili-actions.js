// B站互动动作（点赞 / 投币 / 收藏 / 三连）。只发请求、不碰本地文件系统之外的配额记录。
//
// 为什么单独一个模块：
// - `src/bili-api.js` 只做「读」（推荐流、用户动态、弹幕），而且它的凭据来自 surfcore 自己的
//   `bili/credentials.json`；扫码登录的凭据是 dsh-bili-scroll 插件写在 `~/.dsh/bili-duty/
//   bili_credential.json` 的，字段还多一个 dedeuserid。写操作必须用最新那份，所以这里统一
//   「插件凭据优先、surfcore 凭据兜底」。
// - 这些接口都要 csrf（bili_jct），属于账号级写操作，必须带每日配额，避免一轮值班把号刷成机器人。
//
// 失败一律结构化成 { ok:false, code, error, hint }（AGENTS.md §1.7），不静默吞异常。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const TIMEOUT_MS = 15000;

/** 本文件所在目录（src/）。用 import.meta.url；被塞进 vm 时退回 argv[1]。 */
function moduleDir() {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    const entry = String(process.argv[1] ?? '');
    return entry ? path.dirname(path.resolve(entry)) : process.cwd();
  }
}

const MODULE_DIR = moduleDir();
// <安装根>/third-party/surfcore/src → 上三级就是安装根（.dsh 就在它下面）。
const INSTALL_ROOT = path.resolve(MODULE_DIR, '..', '..', '..');

function looksLikeDshHome(dir) {
  try {
    return (
      fs.existsSync(path.join(dir, 'surfcore', 'config.json')) ||
      fs.existsSync(path.join(dir, 'bili-duty')) ||
      fs.existsSync(path.join(dir, 'profiles'))
    );
  } catch {
    return false;
  }
}

/**
 * DSH 数据目录。
 *
 * **不能只信 `DSH_HOME`**：2026-11-25 实测 DSH 拉起 MCP 子进程时环境里没有这个变量，
 * 于是 `~/.dsh` 兜底指到 用户主目录下的 `.dsh`（真实数据在安装目录旁的 `.dsh`），
 * 结果是「凭据明明在，工具却说找不到凭据」。所以按「环境变量 → 安装根旁的 .dsh → ~/.dsh」
 * 逐个探针，选第一个真有 DSH 数据结构的。
 */
export function dshHome() {
  const env = String(process.env.DSH_HOME || '').trim();
  if (env && looksLikeDshHome(env)) return env;
  const beside = path.join(INSTALL_ROOT, '.dsh');
  if (looksLikeDshHome(beside)) return beside;
  if (env) return env;
  return path.join(os.homedir(), '.dsh');
}

/** 凭据文件候选，顺序即优先级。 */
export function credentialCandidates() {
  const env = String(process.env.SURFCORE_BILI_CREDENTIAL || '').trim();
  const home = dshHome();
  const list = [];
  if (env) list.push(env);
  list.push(path.join(home, 'bili-duty', 'bili_credential.json'));
  list.push(path.join(home, 'surfcore', 'bili', 'credentials.json'));
  return list;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 读凭据：先找到「字段最全」的那份（sessdata + bili_jct + buvid3 缺一不可）。
 * @returns {{ok:true, cred:{sessdata:string,biliJct:string,buvid3:string,mid:string,source:string}}
 *   | {ok:false, code:string, error:string, hint:string}}
 */
export function loadCredential() {
  const tried = [];
  for (const file of credentialCandidates()) {
    tried.push(file);
    const raw = readJson(file);
    if (!raw) continue;
    const sessdata = String(raw.sessdata ?? raw.SESSDATA ?? '').trim();
    const biliJct = String(raw.bili_jct ?? raw.biliJct ?? raw.csrf ?? '').trim();
    const buvid3 = String(raw.buvid3 ?? raw.buvid ?? '').trim();
    const mid = String(raw.dedeuserid ?? raw.DedeUserID ?? raw.mid ?? '').trim();
    if (!sessdata || !biliJct || !buvid3) continue;
    return { ok: true, cred: { sessdata, biliJct, buvid3, mid, source: file } };
  }
  return {
    ok: false,
    code: 'bili.no-credential',
    error: '找不到可用的 B 站凭据（需要 sessdata / bili_jct / buvid3）',
    hint: `先让主人在 B站 扫码登录（bili_login_start → bili_login_poll），或在 B站 里重新登录一次让插件写入 ${tried[0] || '~/.dsh/bili-duty/bili_credential.json'}`,
  };
}

function cookieHeader(cred) {
  const parts = [`SESSDATA=${cred.sessdata}`, `bili_jct=${cred.biliJct}`, `buvid3=${cred.buvid3}`];
  if (cred.mid) parts.push(`DedeUserID=${cred.mid}`, `DedeUserID__ckMd5=1`);
  return parts.join('; ');
}

function friendly(code, message) {
  const map = {
    '-101': ['bili.not-login', 'B站 说未登录（-101）：凭据过期或被风控降级', '重新扫码登录：bili_login_start → bili_login_poll'],
    '-111': ['bili.csrf', 'CSRF 校验失败（bili_jct 与 Cookie 不匹配）', '重新登录让插件重写凭据文件'],
    '-352': ['bili.risk', '触发 B站 风控（-352）', '换网络/等几分钟再试，不要连续重试'],
    '-400': ['bili.bad-request', '请求参数不对（-400）', '确认 bvid 正确'],
    '-404': ['bili.not-found', '视频不存在或已删除（-404）', '检查 bvid'],
    '-403': ['bili.forbidden', '没有权限（-403），可能是私有/版权限制视频', '换一条视频'],
    '34003': ['bili.like-closed', '该视频关闭了点赞（34003）', '跳过这条即可'],
    '34005': ['bili.like-limit', '点赞失败（34005）：可能已达上限', '明天再试，别重试'],
    '34006': ['bili.coin-used', '已经给这条投过币了（34006）', '换一条视频'],
    '34002': ['bili.coin-insufficient', '硬币不够了（34002）', '攒到硬币再说'],
    '34001': ['bili.fav-full', '收藏夹已满（34001）', '整理收藏夹或换一个收藏夹'],
    '11201': ['bili.fav-duplicate', '已经在收藏夹里了（11201）', '无需重复收藏'],
    '65006': ['bili.like-duplicate', '这条已经点过赞了（65006），重复点赞被拒', '不需要再点；要取消传 undo'],
    '65004': ['bili.like-cancel-failed', '取消点赞失败（65004），可能本来就没点过', '跳过即可'],
  };
  const hit = map[String(code)];
  if (hit) return { code: hit[0], error: `${hit[1]}：${message || ''}`.trim(), hint: hit[2] };
  return {
    code: 'bili.api-error',
    error: `B站 接口返回 ${code}: ${message || '未知错误'}`,
    hint: '把 code 和 error 原文发出来看看；连续失败先停手，避免触发风控',
  };
}

async function request(url, { method = 'GET', body } = {}) {
  const cred = loadCredential();
  if (!cred.ok) return { ok: false, ...cred };
  const headers = {
    'User-Agent': UA,
    Referer: REFERER,
    Origin: 'https://www.bilibili.com',
    Cookie: cookieHeader(cred.cred),
    Accept: 'application/json, text/plain, */*',
  };
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body ? new URLSearchParams(body).toString() : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    return {
      ok: false,
      code: 'bili.network',
      error: `请求 B站 失败：${e?.message || e}`,
      hint: '检查网络/代理；B站 直连被墙时先解决网络再试',
    };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    return {
      ok: false,
      code: 'bili.bad-response',
      error: `B站 返回的不是 JSON（HTTP ${res.status}）`,
      hint: '可能是风控页或代理拦截，稍后重试',
    };
  }
  if (json.code !== 0) return { ok: false, ...friendly(json.code, json.message || json.msg) };
  return { ok: true, data: json.data, cred: cred.cred };
}

// ── 配额 ────────────────────────────────────────────────────────────────
const DEFAULT_QUOTA = { like: 60, coin: 3, fav: 30, triple: 5 };

export function quotaFile() {
  return path.join(dshHome(), 'surfcore', 'bili', 'actions-quota.json');
}

/** B站 侧主配置（设置页「B站」标签保存的就是它）。 */
export function biliConfigFile() {
  return path.join(dshHome(), 'surfcore', 'bili.config.json');
}

/**
 * 每日上限，三层合并（后面的覆盖前面的）：
 *   1. DEFAULT_QUOTA
 *   2. 配额文件里的 limits（老的手改口子，保留兼容）
 *   3. 设置页「B站 → 互动配额」写的 actions.limits（优先级最高）
 * 优先级这么排是因为用户点界面就是想立刻生效，界面改完还要去删文件才生效是最气人的。
 */
export function quotaLimits() {
  const limits = { ...DEFAULT_QUOTA };
  for (const source of [readJson(quotaFile())?.limits, readJson(biliConfigFile())?.actions?.limits]) {
    if (!source || typeof source !== 'object') continue;
    for (const [kind, value] of Object.entries(source)) {
      if (!(kind in DEFAULT_QUOTA)) continue;
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) limits[kind] = Math.floor(n);
    }
  }
  return limits;
}

function todayKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readQuota() {
  const raw = readJson(quotaFile());
  if (!raw || typeof raw !== 'object') return { day: todayKey(), used: {} };
  if (raw.day !== todayKey()) return { day: todayKey(), used: {} };
  return { day: raw.day, used: raw.used && typeof raw.used === 'object' ? raw.used : {} };
}

function writeQuota(state) {
  try {
    fs.mkdirSync(path.dirname(quotaFile()), { recursive: true });
    fs.writeFileSync(quotaFile(), JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* 配额写不进去不该阻断动作；失败下次重新计数 */
  }
}

/** 检查并预占额度。返回 {ok} 或结构化失败。 */
export function reserveQuota(kind, amount = 1) {
  const limits = quotaLimits();
  const limit = limits[kind];
  if (limit === 0) {
    return {
      ok: false,
      code: 'bili.quota-disabled',
      error: `今天的「${kind}」额度被配置成 0（已禁用）`,
      hint: '去 设置 → SurfCore → B站 → 互动配额，把对应那一项改成大于 0 的数字',
    };
  }
  const state = readQuota();
  const used = Number(state.used[kind] || 0);
  if (Number.isFinite(limit) && used + amount > limit) {
    return {
      ok: false,
      code: 'bili.quota-exceeded',
      error: `今天已经「${kind}」${used} 次，上限 ${limit}`,
      hint: '明天再来；额度是为了不让账号被当机器人，别硬刷',
    };
  }
  return { ok: true, state, used, limit };
}

function commitQuota(kind, amount = 1) {
  try {
    const state = readQuota();
    state.used[kind] = Number(state.used[kind] || 0) + amount;
    writeQuota(state);
  } catch {
    /* ignore */
  }
}

export function quotaSnapshot() {
  const state = readQuota();
  const limits = quotaLimits();
  const remaining = {};
  for (const kind of Object.keys(limits)) {
    remaining[kind] = Math.max(0, limits[kind] - Number(state.used[kind] || 0));
  }
  return { day: state.day, used: { ...state.used }, limits, remaining, configFile: biliConfigFile() };
}

// ── 动作 ────────────────────────────────────────────────────────────────
/** bvid → aid。收藏接口要 aid（rid）。 */
export async function resolveAid(bvid) {
  const res = await request(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  if (!res.ok) return res;
  const aid = Number(res.data?.aid);
  if (!Number.isFinite(aid) || aid <= 0) {
    return { ok: false, code: 'bili.bad-bvid', error: `拿不到 ${bvid} 的 aid`, hint: '确认 BV 号是否完整' };
  }
  return { ok: true, aid, view: res.data, cred: res.cred };
}

export async function checkLogin() {
  const res = await request('https://api.bilibili.com/x/web-interface/nav');
  if (!res.ok) return res;
  const d = res.data || {};
  if (!d.isLogin) {
    return {
      ok: false,
      code: 'bili.not-login',
      error: 'B站 说未登录（isLogin=false）',
      hint: '重新扫码登录：bili_login_start → bili_login_poll',
    };
  }
  return { ok: true, mid: String(d.mid ?? ''), uname: d.uname ?? '', credSource: res.cred?.source ?? '' };
}

/** 成功新增视频点赞计入每日额度；取消点赞不受额度限制，也不退还已用次数。 */
export async function likeVideo(bvid, { undo = false } = {}) {
  if (!undo) {
    const gate = reserveQuota('like');
    if (!gate.ok) return gate;
  }
  const r = await request('https://api.bilibili.com/x/web-interface/archive/like', {
    method: 'POST',
    body: { bvid, like: undo ? 2 : 1, csrf: loadCredential().cred?.biliJct ?? '' },
  });
  if (!r.ok) return r;
  if (!undo) commitQuota('like');
  return { ok: true, bvid, liked: !undo, message: undo ? '已取消视频点赞' : '已给视频点赞' };
}

/** 投币。count 1 或 2；alsoLike 表示同时点赞（select_like=1）。 */
export async function coinVideo(bvid, { count = 1, alsoLike = false } = {}) {
  const n = count === 2 ? 2 : 1;
  const gate = reserveQuota('coin', 1);
  if (!gate.ok) return gate;
  if (alsoLike) {
    const likeGate = reserveQuota('like');
    if (!likeGate.ok) return likeGate;
  }
  const r = await request('https://api.bilibili.com/x/web-interface/coin/add', {
    method: 'POST',
    body: { bvid, multiply: n, select_like: alsoLike ? 1 : 0, csrf: loadCredential().cred?.biliJct ?? '' },
  });
  if (!r.ok) return r;
  commitQuota('coin', 1);
  if (alsoLike) commitQuota('like');
  return { ok: true, bvid, coins: n, alsoLike, message: `投了 ${n} 个币` };
}

/** 收藏夹列表（用来找默认收藏夹）。 */
export async function listFavoriteFolders() {
  const cred = loadCredential();
  if (!cred.ok) return cred;
  if (!cred.cred.mid) {
    return { ok: false, code: 'bili.no-mid', error: '凭据里没有 uid，列不出收藏夹', hint: '重新登录一次' };
  }
  const r = await request(
    `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(cred.cred.mid)}`,
  );
  if (!r.ok) return r;
  const list = Array.isArray(r.data?.list) ? r.data.list : [];
  return {
    ok: true,
    count: list.length,
    folders: list.map((f) => ({
      id: f.id,
      title: f.title,
      mediaCount: f.media_count,
      default: Number(f.id) === Number(list[0]?.id),
    })),
  };
}

/** 选收藏夹：folderId > 环境变量 > 第一个（B站 的默认收藏夹排在最前）。 */
async function pickFolderId(folderId) {
  if (folderId) return { ok: true, folderId: Number(folderId) };
  const envId = Number(process.env.SURFCORE_BILI_FAV_FOLDER || 0);
  if (envId > 0) return { ok: true, folderId: envId };
  const list = await listFavoriteFolders();
  if (!list.ok) return list;
  if (!list.folders.length) {
    return { ok: false, code: 'bili.no-folder', error: '账号里一个收藏夹都没有', hint: '先在 B站 建一个默认收藏夹' };
  }
  return { ok: true, folderId: list.folders[0].id, folderTitle: list.folders[0].title };
}

/** 收藏 / 取消收藏。 */
export async function favoriteVideo(bvid, { undo = false, folderId = 0 } = {}) {
  const aidRes = await resolveAid(bvid);
  if (!aidRes.ok) return aidRes;
  if (undo) {
    const list = await listFavoriteFolders();
    if (!list.ok) return list;
    const ids = list.folders.map((f) => f.id);
    if (!ids.length) return { ok: true, bvid, favorited: false, message: '本来就没收藏' };
    const r = await request('https://api.bilibili.com/x/v3/fav/resource/deal', {
      method: 'POST',
      body: {
        rid: aidRes.aid,
        type: 2,
        add_media_ids: '',
        del_media_ids: ids.join(','),
        csrf: loadCredential().cred?.biliJct ?? '',
      },
    });
    if (!r.ok) return r;
    return { ok: true, bvid, favorited: false, message: '已取消收藏' };
  }
  const gate = reserveQuota('fav', 1);
  if (!gate.ok) return gate;
  const folder = await pickFolderId(folderId);
  if (!folder.ok) return folder;
  const r = await request('https://api.bilibili.com/x/v3/fav/resource/deal', {
    method: 'POST',
    body: {
      rid: aidRes.aid,
      type: 2,
      add_media_ids: String(folder.folderId),
      del_media_ids: '',
      csrf: loadCredential().cred?.biliJct ?? '',
    },
  });
  if (!r.ok) return r;
  commitQuota('fav', 1);
  return {
    ok: true,
    bvid,
    favorited: true,
    folderId: folder.folderId,
    folderTitle: folder.folderTitle || '',
    message: `已收藏到「${folder.folderTitle || folder.folderId}」`,
  };
}

/** 三连：点赞 + 投 2 币 + 收藏。分步执行，回报每一步结果。 */
export async function tripleVideo(bvid, { folderId = 0 } = {}) {
  const gate = reserveQuota('triple', 1);
  if (!gate.ok) return gate;
  const steps = {};
  steps.like = await likeVideo(bvid);
  steps.coin = await coinVideo(bvid, { count: 2 });
  steps.favorite = await favoriteVideo(bvid, { folderId });
  const failed = Object.entries(steps).filter(([, v]) => !v.ok);
  if (failed.length) {
    return {
      ok: false,
      bvid,
      code: failed[0][1].code || 'bili.partial',
      error: `三连有 ${failed.length} 步没成功：${failed.map(([k, v]) => `${k}(${v.code || 'error'})`).join('、')}`,
      hint: failed[0][1].hint || '看 steps 里每一步的 error',
      steps,
    };
  }
  commitQuota('triple', 1);
  return { ok: true, bvid, message: '三连完成：点赞 + 2 币 + 收藏', steps };
}
