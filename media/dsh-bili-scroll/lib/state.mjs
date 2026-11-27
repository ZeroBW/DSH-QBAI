/**
 * lib/state.mjs —— 插件的"家"与配置
 * ============================================================================
 * 规矩（抄 whale_craft）：**配置、凭证、报告、日志都放插件自己的家** ——
 * `$DSH_HOME/bili-duty/`，**绝不写进插件包目录**（装进 node_modules 后可能只读、升级也会被覆盖）。
 *
 * 还有一件小事但很要紧：vendored 的 `mcp_server.py` 里，凭证路径是
 * `Path(__file__).parent / "bili_credential.json"` —— 所以**运行时要把脚本拷到家目录里再跑**，
 * 这样凭证才会落在家的目录，而不是插件包里。
 * ============================================================================
 */
import { constants, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/**
 * 谷时窗口（北京时间）—— 想改就改这一处。
 * ⭐ 官方口径（2026-09-10 起的新定价）：**高峰 = 工作日 9:00–12:00 与 14:00–18:00，其余全是谷时**
 *    ⇒ 12:00–14:00（夹在两个高峰之间）✓、18:00 之后的一整晚 ✓、以及**整个周末** ✓ 都便宜。
 * ⚠️ 我们原来写的 00:30–08:30 是 DeepSeek **早年**的错峰优惠时段，**已经过时** ✗
 *    —— 2026-10-14 使用者在"陌生人验收"里问「晚上峰谷真的是12点半才开始的吗」才查出来 ✓。
 */
export const WINDOWS = {
  noon: { label: '中午谷时', start: '12:00', end: '14:00' },
  night: { label: '晚上/夜间谷时', start: '18:00', end: '09:00' },
}

/**
 * ⭐ 2026-10-14 真机上踩到的坑（dsh 只留一句 `warning: 1 entry did not activate` + 堆栈）：
 *    `ctx.get('dshHomePath')` 返回的是**函数**，不是字符串！
 *    形状：`dshHomePath(...segments) => join(resolveDshHome(), ...segments)`（whale_craft 就是这么用的）。
 *    我一开始当字符串用（`String(p)`），路径就成了「函数源码 + \bili-duty」⇒ mkdir ENOENT ⇒ apply 抛错 ⇒ 插件不激活。
 */
export function stateDirOf(ctx) {
  let dir = ''
  try {
    const p = ctx?.get?.('dshHomePath')
    if (typeof p === 'function') {
      const v = p('bili-duty')                       // ← 函数形态：把目录名传进去
      if (v) dir = String(v)
    } else if (typeof p === 'string' && p) {
      dir = join(p, 'bili-duty')
    }
  } catch { /* 拿不到就用下面的兜底 */ }
  if (!dir) dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'bili-duty')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

export function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

/** Create a shipped file only if the user does not already have one. */
function seedFile(source, destination) {
  try {
    copyFileSync(source, destination, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
}

/**
 * Seed missing Python helpers. Existing helpers run from the same directory as
 * the credential file and may contain local edits; leave their bytes intact.
 * @param {string} pluginDir Source package directory.
 * @param {string} stateDir Existing bili-duty directory.
 * @param {(message: string) => void} log Diagnostic sink.
 */
export function ensureHomeFiles(pluginDir, stateDir, log = () => {}) {
  const sources = {
    'mcp_server.py': join(pluginDir, 'vendor', 'bilibili-mcp', 'mcp_server.py'),
    'asr.py': join(pluginDir, 'lib', 'asr.py'),
    'favops.py': join(pluginDir, 'lib', 'favops.py'),
  }
  for (const [name, source] of Object.entries(sources)) {
    const destination = join(stateDir, name)
    try {
      if (seedFile(source, destination)) log(`已铺好：${destination}`)
    } catch (error) { log(`铺 ${destination} 失败：${error?.message ?? error}`) }
  }
}

/**
 * 值班章程（prompts/duty.md）放在哪一份 —— 家里那份优先，没有才用插件里那份。
 * （家里那份由下面的 ensureCharter 保证铺好）
 */
export function charterPath(pluginDir, stateDir) {
  const home = join(stateDir, 'duty.md')
  try { if (existsSync(home)) return home } catch { /* 兜底：用插件里那份 */ }
  return join(pluginDir, 'prompts', 'duty.md')
}

/**
 * Seed the duty charter without modifying an existing charter or its ledger.
 * @param {string} pluginDir Source package directory.
 * @param {string} stateDir Existing bili-duty directory.
 * @param {(message: string) => void} log Diagnostic sink.
 */
export function ensureCharter(pluginDir, stateDir, log = () => {}) {
  try {
    if (seedFile(join(pluginDir, 'prompts', 'duty.md'), join(stateDir, 'duty.md'))) log('已铺好值班章程')
  } catch (error) { log(`铺值班章程失败：${error?.message ?? error}`) }
}

/** 'HH:MM' → 当天的分钟数 */
function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm).trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/**
 * 官方定价口径是**北京时间**（见上面 WINDOWS 的注释），
 * 所以取"现在几点"必须换算到 UTC+8，**不能直接用 `now.getHours()`** ——
 * 那个读的是**运行机器自己的时区**：部署在 UTC 的机器上会整整差 8 小时，
 * 谷时窗口全部错位（issue #71）。
 *
 * 中国不实行夏令时，UTC+8 是固定偏移，所以直接按偏移算即可，
 * 不依赖 `Intl` 时区数据库（某些精简 Node/Electron 构建里可能缺）。
 */
const BEIJING_OFFSET_MINUTES = 8 * 60

/** 把一个时刻换算成北京时间的 { 分钟数, 星期几(0=周日) } */
function beijingClock(now) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MINUTES * 60 * 1000)
  return {
    // 用 getUTC* 读那个"平移过的"时刻 ⇒ 得到的就是北京时间的墙上时间
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
  }
}

/**
 * 现在在不在这个窗口里（支持跨零点，比如 23:00–02:00）。
 *
 * ⚠️ 按**北京时间**判断，不是本机时区（issue #71）。
 * ⚠️ 另外：官方口径里**整个周末都是谷时**，所以周六/周日一律返回 true ——
 *    以前这里没判断周末，导致周末的 9–12 / 14–18 被当成高峰、该跑的时候没跑。
 */
export function inWindow(now, win) {
  const start = minutesOf(win.start); const end = minutesOf(win.end)
  if (start === null || end === null) return false
  const { minutes: cur, weekday } = beijingClock(now)
  // 周末全天谷时
  if (weekday === 0 || weekday === 6) return true
  return start <= end ? (cur >= start && cur < end) : (cur >= start || cur < end)
}

/**
 * 本地日期 YYYY-MM-DD。
 *
 * 这里刻意保留**本机时区**：它用于「今天跑过没有」这类按使用者日历翻页的判断，
 * 用本机日期比用北京时间更符合直觉（否则跨时区的使用者在晚上 8 点就被翻页）。
 * 与 `inWindow` 的北京时间口径是两个不同用途，别混。
 */
export function dayKey(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

/**
 * 判重表里的日期格 → YYYY-MM-DD；认不出来返回 null
 * ⭐ 模型会自己写短日期（`10-23`、`2026/10/23`、带时间的）⇒ 这里宽容地认（#133）：
 *   没写年份就按今年补；补出来比今天还晚（比如一月份读到 `12-31`）⇒ 算去年
 */
export function seenDay(raw, now = new Date()) {
  const m = /^(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.exec(String(raw ?? '').trim())
  if (!m) return null
  const mo = Number(m[2]); const d = Number(m[3])
  let y = m[1] ? Number(m[1]) : now.getFullYear()
  const valid = (yy) => { const t = new Date(yy, mo - 1, d); return t.getFullYear() === yy && t.getMonth() === mo - 1 && t.getDate() === d }
  if (!valid(y)) return null
  const p = (n) => String(n).padStart(2, '0')
  if (!m[1] && `${y}-${p(mo)}-${p(d)}` > dayKey(now)) {
    y -= 1
    if (!valid(y)) return null   // 02-29 遇上去年不是闰年
  }
  return `${y}-${p(mo)}-${p(d)}`
}
