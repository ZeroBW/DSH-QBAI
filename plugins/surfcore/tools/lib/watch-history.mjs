/**
 * B站「看过什么」的观看历史（按角色隔离）。
 *
 * 为什么需要单独一份：
 *   原来的 `bili-memory.json` 是从评分/评论/日记反推出来的“记忆”，
 *   只保留有互动的视频；排在前面的 5 条初筛（debrief --no-frames）根本没记。
 *   设置页要回答的是“她今天到底看了什么”，所以这里在真正读视频时直接追加。
 *
 * 写入：`debrief`（浅看/深看都记）与直接调用的 `watch-video`。
 * 路径：`~/.dsh/surfcore/characters/<id>/bili/watch-history.jsonl`
 * 格式：一行一个 JSON，append-only；同一条视频 30 分钟内同模式只记一次。
 */
import fs from 'node:fs'
import path from 'node:path'
import { biliState } from './state-paths.mjs'
import { parseReport } from './bili-duty-report.mjs'

export const WATCH_HISTORY_FILE = () => biliState('watch-history.jsonl')
export const WATCH_HISTORY_ROTATED = () => biliState('watch-history.1.jsonl')
const MAX_BYTES = 2 * 1024 * 1024
const DEDUPE_MS = 30 * 60 * 1000

const localDate = (value) => {
  const t = new Date(value)
  return Number.isFinite(t.getTime()) ? t.toLocaleDateString('sv-SE') : ''
}
const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0))
const short = (text, n) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

function readTail(file, maxBytes = MAX_BYTES) {
  try {
    const stat = fs.statSync(file)
    const start = Math.max(0, stat.size - maxBytes)
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      return buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

/** 只保留展示需要的字段；未知字段不落盘（避免把内部状态写进历史）。 */
export function normalizeWatchEntry(entry = {}) {
  const rawAt = String(entry.at ?? '').trim()
  const dateText = String(entry.date ?? '').trim()
  let at = ''
  let dateOnly = entry.dateOnly === true
  if (rawAt) {
    const t = new Date(rawAt)
    if (Number.isFinite(t.getTime())) at = t.toISOString()
  }
  if (!at && dateText) {
    const t = new Date(`${dateText}T12:00:00+08:00`)
    if (Number.isFinite(t.getTime())) { at = t.toISOString(); dateOnly = true }
  }
  const unknownDate = entry.unknownDate === true
  if (!at) at = unknownDate ? '1970-01-01T00:00:00.000Z' : new Date().toISOString()
  return {
    at,
    unknownDate,
    dateOnly: dateOnly && !unknownDate,
    bvid: /^BV[0-9A-Za-z]{10}$/.test(String(entry.bvid ?? '')) ? String(entry.bvid) : '',
    aid: String(entry.aid ?? ''),
    title: short(entry.title, 180),
    up: short(entry.up, 80),
    upMid: short(entry.upMid, 20),
    duration: clamp(entry.duration, 0, 24 * 3600),
    tname: short(entry.tname, 40),
    mode: ['meta', 'full', 'frames', 'memory'].includes(entry.mode) ? entry.mode : 'meta',
    frames: entry.frames === true,
    source: short(entry.source ?? 'debrief', 24),
    sheet: short(entry.sheet, 400),
    subs: short(entry.subs, 400),
    score: entry.score == null || entry.score === '' || !Number.isFinite(Number(entry.score)) ? null : Number(entry.score),
  }
}

/** 追加一条观看记录；失败不抛（不能因为历史文件坏了就让看视频本身失败）。 */
export function appendWatch(entry = {}, { file = WATCH_HISTORY_FILE() } = {}) {
  try {
    const item = normalizeWatchEntry(entry)
    if (!item.bvid && !item.title) return { ok: false, reason: '缺少 bvid/title' }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 去重：同一条视频、同一种读法、30 分钟内只记一次。
    const recent = readTail(file, 64 * 1024)
      .split('\n')
      .filter(Boolean)
      .slice(-80)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
    const last = recent.findLast?.((x) => x.bvid === item.bvid) ?? [...recent].reverse().find((x) => x.bvid === item.bvid)
    const itemTime = new Date(item.at).getTime()
    if (last && last.mode === item.mode && itemTime - new Date(last.at).getTime() < DEDUPE_MS) {
      return { ok: false, reason: 'duplicate', file }
    }
    // 简单轮转：超过 2MB 就把当前文件改名成 .1，再从空文件开始追加。
    try {
      if (fs.statSync(file).size > MAX_BYTES) {
        const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
        fs.renameSync(file, rotated)
      }
    } catch {}
    fs.appendFileSync(file, `${JSON.stringify(item)}\n`)
    return { ok: true, item, file }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

function parseLines(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch {}
  }
  return out
}

function scoreMap(scoresFile) {
  const all = readJson(scoresFile, {}) ?? {}
  const map = new Map()
  for (const [day, list] of Object.entries(all)) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item?.bv) continue
      map.set(`${day}|${item.bv}`, { score: Number(item.score) || 0, reason: String(item.reason ?? '').slice(0, 120) })
    }
  }
  return map
}

function memoryEntries(memoryFile) {
  const data = readJson(memoryFile, null)
  const entries = Array.isArray(data?.entries) ? data.entries : []
  return entries
    .filter((e) => e && (e.type === 'video' || e.bvid) && e.bvid)
    .map((e) => {
      // ⚠️ 2026-10-23 修：`at: ""` 是空字符串，`??` 不会回落到 date，
      //    new Date('') 无效 → 旧写法回落到 Date.now()，于是**每条无 at 的旧记忆
      //    每次刷新都变成“刚刚看过”**（原神/鸣潮那两条就属于这种）。这里按 date 回填；
      //    连 date 都没有的标 1970 + unknownDate，页面显示「日期未知」，不再冒充今天。
      const rawAt = String(e.at ?? '').trim()
      const dateText = String(e.date ?? '').trim()
      let at = ''
      let dateOnly = false
      if (rawAt) {
        const t = new Date(rawAt)
        if (Number.isFinite(t.getTime())) at = t.toISOString()
      }
      if (!at && dateText) {
        const t = new Date(`${dateText}T12:00:00+08:00`)
        if (Number.isFinite(t.getTime())) { at = t.toISOString(); dateOnly = true }
      }
      const unknownDate = !at
      if (!at) at = '1970-01-01T00:00:00.000Z'
      return {
        at,
        unknownDate,
        dateOnly,
        bvid: String(e.bvid ?? ''),
        title: short(e.title, 180),
        up: '',
        duration: 0,
        mode: 'memory',
        source: 'memory',
        // bili-memory 里没评分的条目 score 默认是 0；没有 reason 的 0 分不要当成“0/20”。
        score: (Number.isFinite(Number(e.score)) && (Number(e.score) > 0 || e.reason))
          ? Number(e.score) : null,
        reason: short(e.reason, 120),
        backfilled: true,
      }
    })
}

function readDutyEntries(dir, today) {
  const items = []
  if (!dir) return { items, unavailable: false }
  let files
  try {
    files = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return { items, unavailable: error.code !== 'ENOENT' }
  }
  const names = files.filter((f) => f.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(f.name) && f.name.slice(0, 10) <= today)
    .map((f) => f.name).sort().reverse().slice(0, 30)
  let unavailable = false
  for (const name of names) {
    try {
      const file = path.join(dir, name)
      if (fs.statSync(file).size > MAX_BYTES) { unavailable = true; continue }
      for (const pick of parseReport(fs.readFileSync(file, 'utf8'))) {
        if (!/^BV[0-9A-Za-z]{10}$/.test(pick.bv) || !pick.title) continue
        const date = name.slice(0, 10)
        const at = new Date(`${date}T12:00:00`)
        if (!Number.isFinite(at.getTime()) || localDate(at) !== date) continue
        items.push({ ...normalizeWatchEntry({
          bvid: pick.bv, title: pick.title, up: pick.up, at: at.toISOString(), dateOnly: true, source: 'bili-duty',
        }), mode: 'report', reportDate: date })
      }
    } catch {
      unavailable = true
    }
  }
  return { items, unavailable }
}

/** Read role history, with optional account-level daily report entries. */
export function readWatchHistory({
  file = WATCH_HISTORY_FILE(),
  memoryFile = biliState('bili-memory.json'),
  scoresFile = biliState('scores.json'),
  dutyReportDir,
  limit = 200,
  q = '',
  days = 0,
  now = Date.now(),
} = {}) {
  const rotated = file.replace(/\.jsonl$/, '.1.jsonl')
  const raw = [...parseLines(readTail(rotated)), ...parseLines(readTail(file))]
  const entries = raw
    .map((x) => normalizeWatchEntry(x))
    .filter((x) => x.bvid || x.title)
    .sort((a, b) => new Date(a.at) - new Date(b.at))

  // 展示去重：同一条视频 30 分钟内的“浅看→深看”只留一行，并保留更深的读法/截图。
  // 隔天重看（>30 分钟）仍会保留两条，历史里能看出“又刷了一遍”。
  const rank = { memory: 0, meta: 1, full: 2, frames: 3 }
  const compact = []
  for (const item of entries) {
    const prev = compact[compact.length - 1]
    if (prev && prev.bvid === item.bvid
      && new Date(item.at) - new Date(prev.at) < DEDUPE_MS) {
      const deeper = (rank[item.mode] ?? 0) >= (rank[prev.mode] ?? 0)
      const merged = {
        ...prev,
        ...(deeper ? item : {}),
        at: deeper ? item.at : prev.at,
        mode: deeper ? item.mode : prev.mode,
        unknownDate: prev.unknownDate === true || item.unknownDate === true,
        dateOnly: prev.dateOnly === true || item.dateOnly === true,
        frames: prev.frames || item.frames,
        sheet: (deeper ? item.sheet : prev.sheet) || prev.sheet || item.sheet,
        subs: (deeper ? item.subs : prev.subs) || prev.subs || item.subs,
        score: item.score ?? prev.score,
      }
      compact[compact.length - 1] = merged
    } else {
      compact.push(item)
    }
  }

  const seenBv = new Set(compact.map((x) => x.bvid).filter(Boolean))
  for (const item of memoryEntries(memoryFile)) {
    if (seenBv.has(item.bvid)) continue
    seenBv.add(item.bvid)
    compact.push(item)
  }

  const today = localDate(now)
  const duty = readDutyEntries(dutyReportDir, today)
  const seenDay = new Set(compact.filter((x) => x.bvid).map((x) => `${localDate(x.at)}|${x.bvid}`))
  for (const item of duty.items) {
    const key = `${localDate(item.at)}|${item.bvid}`
    if (seenDay.has(key)) continue
    seenDay.add(key)
    compact.push(item)
  }

  const scores = scoreMap(scoresFile)
  for (const item of compact) {
    const hit = scores.get(`${localDate(item.at)}|${item.bvid}`)
    if (!hit) continue
    if (item.score == null) item.score = hit.score
    if (!item.reason) item.reason = hit.reason
  }

  const cutoff = Number(days) > 0 ? now - Number(days) * 86400000 : 0
  const query = String(q ?? '').trim().toLowerCase()
  const all = compact
    .filter((x) => !cutoff || new Date(x.at).getTime() >= cutoff)
    .filter((x) => !query || `${x.title} ${x.up} ${x.bvid}`.toLowerCase().includes(query))
    .sort((a, b) => new Date(b.at) - new Date(a.at))

  const watched = all.filter((x) => x.mode !== 'report')
  const weekAgo = now - 7 * 86400000
  return {
    file,
    memoryFile,
    ...(dutyReportDir ? { dutyReports: { unavailable: duty.unavailable } } : {}),
    items: all.slice(0, Math.max(1, Math.min(1000, Number(limit) || 200))),
    total: all.length,
    stats: {
      today: watched.filter((x) => localDate(x.at) === today).length,
      last7d: watched.filter((x) => new Date(x.at).getTime() >= weekAgo).length,
      deep: watched.filter((x) => x.mode === 'full' || x.mode === 'frames').length,
      backfilled: watched.filter((x) => x.backfilled).length,
      uniqueVideos: new Set(watched.map((x) => x.bvid).filter(Boolean)).size,
      ...(dutyReportDir ? { reportPicks: all.length - watched.length } : {}),
    },
    generatedAt: new Date().toISOString(),
  }
}
