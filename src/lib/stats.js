/**
 * 收听时长统计（本地记录，不上传服务器）
 *
 * 需求：家长要能看到孩子「今天听了什么、各听了多久、上午/下午分别是多少」，
 * 粒度到**作品**（书名），不到单集。所以每条记录只存书名，不存章节。
 *
 * 设计取舍：
 *  - 累积式记录：播放中每 FLUSH_MS 落一次盘，只累加"真实在播的秒数"，
 *    暂停时立刻结算 —— 这样统计的是"听了多久"，而不是"开着 App 多久"。
 *  - 按 30 分钟粒度切片存储，而不是每 N 秒写一条：否则一天会有上千条记录，
 *    JSON 存储会越来越大、设置页也会变慢。同一天同一本书同半小时合并成一条。
 *  - 只保留最近 KEEP_DAYS 天，自动清理，避免无限增长。
 *  - 跨天 / 后台挂起：一次结算最多认 MAX_GAP 秒，且按本地零点拆分归属日期，
 *    绝不把昨晚定时器被挂起的整段时间算进「今天」的家长配额。
 *
 * 记录结构：{ d: 'YYYY-MM-DD', b: 'bookId', t: '书名', s: 起始时间戳, sec: 秒数 }
 * 取"上午/下午"时用 s（该片段起始时刻）判断，而不是 d，所以要存时间戳。
 */
import { store, CONFIG_KEYS } from './store.js'

const KEEP_DAYS = 60          // 只留最近 60 天
const FLUSH_MS = 30000        // 每 30 秒结算一次
const SLOT_MS = 30 * 60 * 1000 // 同类记录合并到 30 分钟一档
// 单次结算最多认 30 分钟：后台 WebView 定时器被系统挂起后，JS 无法证明挂起期间
// 一直在播，不能把整段Gap（尤其跨过零点）算进恢复当天的时长配额。
const MAX_GAP = 30 * 60
// 未落盘盲区上限（FLUSH_MS + 一点余量）：只给家长 quota 闸门兜底，
// 绝不让陈旧的 cur 残留顶掉一整天的额度。
const PENDING_MAX_SEC = 60

let cache = null              // 记录数组（内存副本）
let cur = null                // 正在累积的播放：{ bookId, title, lastAt }
let timer = null
let queue = Promise.resolve() // 串行队列：startListening/stopListening/tick 不交错

function todayKey(ts = Date.now()) {
  const d = new Date(ts)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 本地当天 0 点的时间戳（零点切分用，不能用 UTC） */
function startOfToday(ts = Date.now()) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 本地下一个 0 点（用 setHours(24) 而不是 +86400000，夏令时也对） */
function nextMidnight(ts) {
  const d = new Date(ts)
  d.setHours(24, 0, 0, 0)
  return d.getTime()
}

/** 串行执行：即使前一个任务失败，后一个也必须跑（尤其 cur 的清理） */
function enqueue(fn) {
  const next = queue.then(fn, fn)
  queue = next.catch(() => {})
  return next
}

async function load() {
  if (cache) return cache
  cache = (await store.getJSON(CONFIG_KEYS.listeningLog, [])) || []
  if (!Array.isArray(cache)) cache = []
  return cache
}

async function save() {
  // 清理过期
  const cutoff = Date.now() - KEEP_DAYS * 86400000
  cache = (cache || []).filter(r => r && r.s >= cutoff)
  await store.setJSON(CONFIG_KEYS.listeningLog, cache)
}

/** 把一段秒数记到当前播放的书上（按 30 分钟档合并，日期取片段起始时刻） */
async function addSeconds(sec, at = cur?.lastAt) {
  if (!cur || !(sec > 0) || at == null) return
  const list = await load()
  const slot = Math.floor(at / SLOT_MS) * SLOT_MS
  const day = todayKey(at)
  // 同一天、同一本书、同一半小时候的档 → 累加，不再新增记录
  const hit = list.find(r => r.b === cur.bookId && r.d === day && Math.floor(r.s / SLOT_MS) * SLOT_MS === slot)
  if (hit) hit.sec += sec
  else list.push({ d: day, b: cur.bookId, t: cur.title, s: at, sec })
}

/** 只结算当前 cur，不进队列（调用方必须持有队列） */
async function flushUnlocked() {
  if (!cur) return
  try { await tick() } catch (_) { }
}

/**
 * 开始/继续计时。
 * @param {string} bookId
 * @param {string} title 书名（统计只到作品粒度，不记章节）
 */
export function startListening(bookId, title) {
  if (!bookId) return Promise.resolve()
  return enqueue(async () => {
    // onState 在播放中会被反复调用（每次状态事件）。同一本书、同一天继续播时直接返回：
    // 既不要重建 record（会重复写盘），也不要动 lastAt ——
    // lastAt 是 tick 计算 delta 的基准，一改就会把基准推后，时长永远累积不上。
    // 跨天则要重建：昨天残留的 cur 不能把昨夜的时间带进今天的会话。
    if (cur && cur.bookId === bookId && todayKey(cur.lastAt) === todayKey()) return
    await flushUnlocked()
    cur = { bookId, title: title || '未命名', lastAt: Date.now() }
    if (timer) clearInterval(timer)
    timer = setInterval(() => { enqueue(() => tick()).catch(() => {}) }, FLUSH_MS)
    await tick()   // 立刻落一条（0 秒不写盘，建立计时基准）
  })
}

/** 累加自上次以来的秒数并落盘（按本地零点拆分，每段归各自日期） */
async function tick() {
  if (!cur) return
  const now = Date.now()
  const from = cur.lastAt
  cur.lastAt = now
  // 从上次结算起只认 MAX_GAP 秒；超出说明 JS 定时器被系统挂起，挂起时长不算收听。
  // 锚点是 from（上次确认在播的时刻）而不是 now：这样隔夜挂起后回前台，
  // 补认的也是昨晚那一段，绝不会把今天的时段算成收听、砸掉次日配额。
  // 再按零点切段：跨夜时昨天的部分归昨天，今天的部分归今天。
  const creditedTo = Math.min(now, from + MAX_GAP * 1000)
  let segStart = from
  while (segStart < creditedTo) {
    const segEnd = Math.min(creditedTo, nextMidnight(segStart))
    const sec = (segEnd - segStart) / 1000
    if (sec > 0) {
      await addSeconds(sec, segStart)
      await save()
    }
    segStart = segEnd
  }
}

/** 暂停/停止播放时结算（即使在途 tick 抛错也必须清空 cur） */
export function stopListening() {
  return enqueue(async () => {
    if (timer) { clearInterval(timer); timer = null }
    try { await tick() } catch (_) { }
    cur = null
  })
}

/** 正在累积但还没落盘的秒数（30s flush 周期内的盲区）。家长 quota 闸门用 */
export function pendingSeconds() {
  if (!cur) return 0
  const now = Date.now()
  // 与 tick 同口径：锚定 cur.lastAt、只认 MAX_GAP 内、不跨零点，
  // 且不超过一个 flush 周期多一点的余量
  const to = Math.min(now, cur.lastAt + MAX_GAP * 1000)
  const from = Math.max(cur.lastAt, startOfToday(now))
  return Math.max(0, Math.min((to - from) / 1000, PENDING_MAX_SEC))
}

/** 切换作品时用（内部会先结算上一本） */
export function flush() {
  return enqueue(() => flushUnlocked())
}

// ---------------- 查询 ----------------

/** 取某天的全部记录（默认今天） */
export async function dayRecords(day = todayKey()) {
  const list = await load()
  return list.filter(r => r.d === day).sort((a, b) => a.s - b.s)
}

/**
 * 汇总：某天按作品聚合
 * @returns [{ bookId, title, sec, sessions: [{ from, to, sec, period }] }]
 */
export async function summaryByBook(day = todayKey()) {
  const recs = await dayRecords(day)
  const map = new Map()
  for (const r of recs) {
    const key = r.b || r.t
    if (!map.has(key)) map.set(key, { bookId: r.b, title: r.t, sec: 0, sessions: [] })
    const b = map.get(key)
    b.sec += r.sec
    b.sessions.push({ from: r.s, to: r.s + r.sec * 1000, sec: r.sec, period: periodOf(r.s) })
  }
  return [...map.values()].sort((a, b) => b.sec - a.sec)
}

/** 汇总：某天上午/下午各多少秒 */
export async function summaryByPeriod(day = todayKey()) {
  const recs = await dayRecords(day)
  const out = { morning: 0, afternoon: 0, evening: 0 }
  for (const r of recs) out[periodOf(r.s)] += r.sec
  return out
}

/** 按起始时刻分时段：凌晨/上午 0-12、下午 12-18、晚上 18-24 */
export function periodOf(ts) {
  const h = new Date(ts).getHours()
  if (h < 12) return 'morning'
  if (h < 18) return 'afternoon'
  return 'evening'
}

export const PERIOD_LABEL = { morning: '上午', afternoon: '下午', evening: '晚上' }

/** 有记录的日期列表（倒序），用于统计页切换 */
export async function daysWithRecords() {
  const list = await load()
  return [...new Set(list.map(r => r.d))].sort().reverse()
}

/** 清空全部统计（设置页提供） */
export function clearAll() {
  return enqueue(async () => {
    cache = []
    if (timer) { clearInterval(timer); timer = null }
    cur = null
    await store.setJSON(CONFIG_KEYS.listeningLog, [])
  })
}

/** 把秒数格式化成「1 小时 23 分」 */
export function fmtDuration(sec) {
  // ⚠️ 必须先整体四舍五入到分钟、再拆小时和分。
  // 早先写成 h=floor(s/3600)、m=round(s%3600/60)：3599 秒会得到
  // h=0、m=60 →「60 分钟」（进位没同步到小时），59 秒又变成「1 分钟」。
  // 与 app.js 的 fmtDur 用同一套口径，避免两个页面显示不一致。
  const s = Math.max(0, Math.round(sec || 0))
  if (s < 60) return `${s} 秒`
  const totalMin = Math.round(s / 60)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  if (h && m) return `${h} 小时 ${m} 分`
  if (h) return `${h} 小时`
  return `${m} 分钟`
}

/** 时间点 → HH:MM */
export function fmtClock(ts) {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export { todayKey }
