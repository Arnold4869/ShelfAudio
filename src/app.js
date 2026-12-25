/**
 * ShelfAudio 主程序：路由 + 模式切换 + 各视图渲染
 *
 * 界面只有一套（2026-09-12 老板要求取消儿童/成人模式分类）：
 *   大卡片书架 + 语音搜索 + 极简大字播放页；家长相关的操控项收在「家长设置」里（要密码）。
 */
import { hub, ndId } from './lib/servers.js'
import { AbsApi } from './lib/api.js'
import { store, CONFIG_KEYS } from './lib/store.js'
import { buildWarmupPlan, isValidLastListen, isFreshEnough } from './lib/faststart.js'
import { icon } from './lib/icons.js'
import { fallbackCover } from './lib/cover.js'
import { BookPlayer } from './lib/player.js'
import { renderShelf } from './views/shelf.js'
import { renderPlayer } from './views/player.js'
import { renderSearch } from './views/search.js'
import { renderSettings } from './views/settings.js'
import { renderAbout } from './views/about.js'
import { openVoiceOverlay } from './lib/voice-ui.js'
import { startListening, stopListening, flush, todayKey } from './lib/stats.js'
import { playbackGate, volumeCap } from './lib/parental.js'
import { onTrackCompleted, clearTrackSleepOnBookEnd } from './lib/sleep.js'
import { localTrackUriLazy } from './lib/offline.js'
import { recordContinue, removeContinueLocal } from './lib/continue-local.js'
import { loadHistory, unhideHistoryEntry } from './lib/history.js'
import { initHaptics } from './lib/haptics.js'
import { syncToServer } from './lib/favs.js'
import { onAppResume } from './lib/permissions.js'
import { t } from './lib/terms.js'

window.__abs = hub   // player.js 需要（多源门面，按 sessionId 前缀分派）

// ---------------- 全局状态 ----------------
export const state = {
  mode: 'kid',
  libraries: [],
  libraryId: null,
  player: null,
  current: null,      // { item, tracks, sessionId, title, cover, duration }
  items: [],
  // items 的归属（P1 §3.6，2026-10-12）：state.items 是跨源共享的全局列表，
  // 只由书架页写入。切源/登出/换库后必须连同这两个标记一起失效，
  // 否则搜索页/缓存页会拿到上一源的条目（封面空白、点开报错）。
  itemsSrc: null,        // 写入时 hub.active（'abs' | 'nd'）
  itemsLibraryId: null,  // 写入时 state.libraryId
  kidPin: '',
}

// ---------------- 工具 ----------------
export function $(sel) { return document.querySelector(sel) }
export function h(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild }
export function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }

export function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0))
  const hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60
  const p = n => String(n).padStart(2, '0')
  return hh > 0 ? `${hh}:${p(mm)}:${p(ss)}` : `${mm}:${p(ss)}`
}

export function fmtDur(sec) {
  // 先整体四舍五入到分钟再拆分，否则 7199s 会算成「1 小时 60 分」（分钟进位没同步到小时）
  // 2026-10-10 审计修：NaN/undefined 直接进来会输出「NaN 秒」—— Number 先归一。
  const n = Number(sec)
  const s = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0
  if (s < 60) return `${s} 秒`            // 避免出现「0 分钟」
  const totalMin = Math.round(s / 60)
  const hh = Math.floor(totalMin / 60)
  const mm = totalMin % 60
  if (hh > 0) return `${hh} 小时 ${mm} 分`
  return `${mm} 分钟`
}

let toastTimer = null
export function toast(msg, ms = 2200) {
  const el = $('#toast')
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms)
}

// ---------------- 路由 ----------------
const routes = {}
export function route(name, fn) { routes[name] = fn }

let currentCleanup = null

// ---------------- 视图历史栈 ----------------
// 栈逻辑抽到 lib/view-stack.js（2026-10-12 审计修 §3.2 配套）：纯数据操作，
// node 单测直接驱动（scripts/test-view-stack.mjs）。这里保留同名导出，
// 原有引用（currentView/viewHistory）不受影响。
import {
  rememberView, popForBack, snapshotViewStack, restoreViewStack, topView,
  currentView, viewHistory,
} from './lib/view-stack.js'
// 维持 app.js 原有的对外导出面（此前 currentView/viewHistory 由这里导出）
export { currentView, viewHistory }

/**
 * 返回上一页。没有历史（或历史只有当前页）时回 fallback。
 * @param {string} fallback 兜底视图名
 */
export async function goBack(fallback = 'kidhome') {
  // 2026-10-10 审计修（P0）：无防重入 —— 连点两下返回，第一次 pop 后 go() 进入
  // await fn（专辑/歌手页拉网络，窗口 1~3 秒），第二次点击又 pop 一层且两个 go()
  // 并发跑，后者把前者刚渲染一半的 DOM 清掉 → 栈多弹一层 + 视图错乱。
  // 导航进行中直接忽略多余的返回点击。
  if (goBack._busy) return
  goBack._busy = true
  try {
    // 栈操作交给 lib/view-stack.js 的 popForBack（含 album songId 剥离，§3.2）
    const prev = popForBack()
    if (prev) {
      // ⚠️ keep=true（P1 §3.2，2026-10-12）：上一页要「原地重渲染」，渲染入参
      // 必须是它**自己栈里存的**参数，不能用 goBack 现场传的 prev.params 再覆盖
      // 一遍 —— 0.14.0 的 replace 合并修的是「深链参数被洗掉」，但它合并的是
      // 「上一个视图的渲染入参」，等于让上一页拿自己上次渲染的快照再洗一次参数
      // （stats 的 day/cal 丢失、album.id 被洗成空 → 被踢回首页）。keep 语义下
      // rememberView 只更新 name 不动 params，栈里那份原样生效。
      await go(prev.name, prev.params, { replace: true, keep: true })
      return
    }
    await go(fallback, {}, { replace: true })
  } finally {
    goBack._busy = false
  }
}

export async function go(name, params = {}, opts = {}) {
  const fn = routes[name]
  if (!fn) { console.warn('no route', name); return }
  // 2026-10-10 审计修（P0 返回栈错位）：rememberView 先压栈，但 parents 路由在
  // PIN 取消时直接 return —— 视图没变、栈却已经把 parents 压进去了。之后返回会
  // 弹进一个「已经放弃进入」的家长设置页，还再弹一次 PIN。快照栈，路由返回 false
  // （PIN 取消 / 主动放弃进入）就回滚，等价于这次导航没发生过。
  const stackSnapshot = snapshotViewStack()
  rememberView(name, params, opts)

  // 卸载上一个视图的监听，否则每次进播放页都会累加 window 事件监听
  if (typeof currentCleanup === 'function') {
    try { currentCleanup() } catch (_) {}
    currentCleanup = null
  }
  // 离开页面时关掉语音浮层，避免它挂着麦克风。
  // 性能（2026-09-13 审计）：动态 import + 桥调用每次切页都跑。语音浮层没打开时
  // （绝大多数切页），两个都白做 —— 浮层存在才需要清理。
  if (document.querySelector('.voice-overlay')) {
    document.querySelectorAll('.voice-overlay').forEach(e => e.remove())
    try {
      const { forceStopCurrent } = await import('./lib/voice.js')
      await forceStopCurrent()
    } catch (_) {}
  }

  // 旧底栏**先留在 dock 上**，等新页面 render 完再处理 ——
  // 之前是先删掉旧的，新底栏要等 render（可能含网络 await）完才出现，
  // 期间 dock 空一下，切页签时底栏「闪一下」（老板 2026-09-12 报告）。
  const root = $('#view')
  root.innerHTML = ''
  // 复审修正：渲染崩溃要留痕（console.error），不能静默混同于「主动放弃」。
  const r = await fn(root, params).catch(e => { console.error('render failed', name, e); return false })
  if (r === false) {
    // 路由主动放弃（家长 PIN 取消等）或渲染失败：回滚返回栈并重渲染上一个视图
    // （复审修正：旧视图 DOM 已被清空，只回滚栈不重渲染 = 白屏）。
    // 三审修正（无限递归防护）：若回滚目标的渲染也崩溃，再回滚再 go 会无限递归
    // → 栈溢出。回滚重渲染只允许一层；第二层失败直接渲染静态错误页兜底。
    restoreViewStack(stackSnapshot)
    const top = topView()
    if (opts._rollbackRender) {
      // 我们已经是「回滚中的重渲染」且又失败了：别再递归，给用户一个能看的页面
      root.innerHTML = `<div class="empty" style="margin-top:40vh"><div class="glyph">${icon('warning', 44)}</div>
        页面出错了，点返回或重试<br>
        <button class="btn" id="_errBack" style="margin-top:12px">返回</button></div>`
      const b = root.querySelector('#_errBack')
      if (b) b.onclick = () => goBack('kidhome')
      return
    }
    if (top) await go(top.name, top.params, { replace: true, _rollbackRender: true })
    return
  }
  currentCleanup = typeof root._cleanup === 'function' ? root._cleanup : null
  // 演唱者可点（老板 2026-09-19）：所有视图统一在这里挂一次委托。
  // 视图内部再各自 wireArtistLinks() 会叠加监听器（go() 不清理 #view 上的监听），
  // 所以约定**视图内部不再自己挂**，全部走这一个入口。
  import('./lib/artist-links.js').then(m => m.wireArtistLinks(root)).catch(() => {})
  // 把底栏从 #view 移进底部 dock 容器（和迷你条同一个表面 → 视觉上连成一整块）。
  // ⚠️ 新视图**没有**底栏时（如全屏播放页）必须把旧底栏删掉 ——
  // 只写 `if (tabsEl)` 会留下上一个页面（书架/搜索/设置）的底栏，
  // 播放页因此凭空多出一条底栏，把「倍速/定时/选集」压住只露上半截
  // （老板 2026-09-13 实机反馈）。播放页是全屏播放器，本身不需要底栏。
  const tabsEl = root.querySelector('.kid-tabs')
  const dock = $('#dock')
  if (dock) {
    document.querySelectorAll('.kid-tabs').forEach(e => e.remove())
    if (tabsEl) dock.appendChild(tabsEl)
  }
  document.body.dataset.tabs = tabsEl ? '1' : '0'
  updateMini()
  syncDockHeight()
}

/** 把 dock 的真实高度写进 --dock-h，供内容底部留白与 FAB 定位使用。
 *  之前是手写 calc(--safe-bottom + --mini-h + --tabs-h + ...)，常量一改就错位、
 *  差 1px 就露缝；手动调用又容易漏（迷你条显隐、安全区变化都会改高度）。
 *  所以用 ResizeObserver 盯着它，高度一变就更新，永远准确。 */
function syncDockHeight() {
  const dock = $('#dock')
  if (!dock) return
  const h = dock.getBoundingClientRect().height
  // 性能（2026-09-13 审计）：写 CSS 自定义属性会让整棵树的样式失效并触发重算。
  // 这个函数在播放中由 updateMini 每秒调用一次，值其实几乎不变 ——
  // 值相同就跳过，省掉每秒一次的全树样式重算。
  if (h === _lastDockH) return
  _lastDockH = h
  document.documentElement.style.setProperty('--dock-h', h + 'px')
}
let _lastDockH = -1

function watchDock() {
  const dock = $('#dock')
  if (!dock || dock._saWatched) return
  dock._saWatched = true
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(syncDockHeight).observe(dock)
  }
  syncDockHeight()
}

// ---------------- 家长锁 ----------------
export function requireParentPin() {
  return new Promise(resolve => {
    if (!state.kidPin) { resolve(true); return }   // 没设密码则不拦
    const lock = $('#lock'), input = $('#lockPin'), err = $('#lockErr')
    input.value = ''
    err.textContent = ''
    lock.classList.remove('hidden')
    lock.dataset.day = todayKey()   // 跨天回前台时自动撤掉昨天的等待（见 onAppResume）
    setTimeout(() => input.focus(), 80)

    const cleanup = () => {
      lock.classList.add('hidden')
      delete lock.dataset.day
      $('#lockOk').onclick = null; $('#lockCancel').onclick = null
      input.onkeydown = null
    }
    const ok = () => {
      if (input.value === state.kidPin) { cleanup(); resolve(true) }
      else { err.textContent = '密码不对，再试一次'; input.value = ''; input.focus() }
    }
    $('#lockOk').onclick = ok
    $('#lockCancel').onclick = () => { cleanup(); resolve(false) }
    input.onkeydown = e => { if (e.key === 'Enter') ok() }
  })
}

// ---------------- 家长管控：播放中的到点自停 ----------------
let _guardTimer = null
function _armGuardTimer() {
  // 每 60 秒复查一次：不在时段内 / 当天额度用完 → 柔和暂停 + 提示。
  // 为什么不用精确 setTimeout 到结束点：后台 JS 定时器会被挂起（锁屏听书场景），
  // 60s 轮询 + tick 里记录的真实收听秒数（暂停时不计时）组合起来误差 ≤ 1 分钟。
  if (_guardTimer) return
  _guardTimer = setInterval(async () => {
    const p = state.player
    if (!p?.playing) return
    try {
      const g = await playbackGate()
      if (g.blocked) {
        await p.pause()
        // 到点自停后立刻给家长一个续时的机会（老板 2026-09-27）：
        // 孩子正听着被掐，家长在旁边就能马上输密码续上，不用再点一次播放。
        // 只有「时长用完」能续（时段问题给提示即可，加时无意义）。
        if (g.kind === 'quota') {
          if (await _offerExtend(g)) {
            // 家长真的加了时 → 原地续播（不断在这集位置，孩子无感）
            try { await p.play() } catch (_) {}
          }
          // 没加时（取消/输错）→ _offerExtend 里已 toast 过原因，不再重复
        } else {
          toast(g.message)
        }
      }
    } catch (_) {}
  }, 60000)
}

/**
 * 闸门拦下 → 先告诉用户原因，再问家长「要不要加时」。
 * 加成了返回 true（调用方放行），否则 false（维持原判）。
 *
 * 只对 quota（今日时长用完）开放：时段限制是「几点能听」的问题，
 * 家长要改的是时段不是时长 —— 老板 2026-09-27 原话是「达到时间后可以输入
 * 家长密码继续设置时间」，即时长到点续时。
 * 没设家长密码直接返回 false（锁都开不了，照旧提示即可）。
 */
async function _offerExtend(gate) {
  toast(gate.message)              // 先说清为什么被拦（孩子/家长都要看到）
  if (!state.kidPin) return false  // 没设密码 = 没人能解锁
  const { openParentalExtend } = await import('./lib/parental-extend.js')
  return !!(await openParentalExtend(gate))
}

/**
 * 恢复播放前的闸门（注入给 BookPlayer.toggle()，2026-09-27）。
 * 迷你条 / 播放页大播放键都走 toggle()，这里是它们唯一的拦截点。
 * @returns {Promise<boolean>} true=放行播放；false=维持暂停（原因已提示）
 */
export async function resumeGate() {
  let gate = await playbackGate()
  if (gate.blocked && gate.kind === 'quota' && await _offerExtend(gate)) {
    gate = await playbackGate()   // 加时后重判
  }
  if (gate.blocked) {
    if (gate.kind !== 'quota') toast(gate.message)   // 时段类原因在这里补提示
    return false
  }
  return true
}

// ---------------- 播放器装配 ----------------
export function initPlayer() {
  if (state.player) return state.player
  const p = new BookPlayer({
    onTime: ({ currentTime, duration, trackIndex }) => {
      window.dispatchEvent(new CustomEvent('sa:time', { detail: { currentTime, duration, trackIndex } }))
    },
    onState: (s) => {
      window.dispatchEvent(new CustomEvent('sa:state', { detail: s }))
      updateMini()
      // 收听时长统计：只在"真的在播"时计时，暂停立刻结算
      // （统计的是听了多久，不是开着 App 多久）
      if (s?.isPlaying) {
        const c = state.current
        if (c) {
          startListening(c.item?.id, c.title).catch(() => {})
          _armGuardTimer()   // 家长管控：播放中定期复查（到点/超时自动停）
        }
      } else {
        stopListening().catch(() => {})
      }
    },
    /** 播放器压停幽灵播放（focus-guard / ghost-guard）后回调：进度落库 */
    onGhostPause: () => {
      try { state.player?._syncProgress?.(true) } catch (_) {}
      updateMini()
    },
    onTrackChange: (t) => {
      window.dispatchEvent(new CustomEvent('sa:track', { detail: t }))
      // §4.9（2026-10-12）：切歌时刷新迷你条副标题。播放页内的 sa:track 会
      // 刷新大字标题，但其它页面上的迷你条不会 —— 跨页面时副标题停在上一首。
      // updateMini() 内部有「值没变不动 DOM」的短路，成本极低。
      updateMini()
    },
    // 睡眠定时·按章节/歌曲（老板 2026-09-16）：本集播完 → 消耗一次，
    // 到点返回 true 让播放器停在这一集（不推进下一集，避免"下一集刚出声就被掐"）。
    // 放在播放器里而不是视图里，是因为视图可能不在播放页（定时要跨页面生效）。
    // itemId 一并传入：sleep 模块用它识别「换书/换源」并把计数作废（P1 §3.1）。
    onBeforeAdvance: (itemId) => onTrackCompleted(itemId),
    // 整本书/整张专辑播完 → 按章节定时的剩余计数静默清零
    // （计数只对当前这本书有意义，残留到下一本书会"刚听 1 集就被莫名暂停"）
    onBookEnd: () => clearTrackSleepOnBookEnd(),
    onEnd: () => { toast(t('finished')); updateMini() },
  })
  state.player = p
  window.__saPlayer = p   // voice.js 在语音结束后需要它恢复播放
  // 家长管控兜底闸门（2026-09-27）：恢复播放的唯一入口 toggle() 的守门人。
  // 到点被自停后点播放键 = 触发家长加时流程（时长用完时），拦住孩子绕过。
  p._saGate = resumeGate
  p.init()
  return p
}

// ---------------- 开始播放一本书 ----------------
export async function playItem(item, { startTime } = {}) {
  // 家长管控闸门（老板 2026-09-13）：不在允许时段 / 当天时长用完 → 直接拦下，
  // 连"加载中"都不显示，避免孩子以为坏了反复点。播放中途到点由 onState 里那个
  // 定时检查负责（见 initPlayer 的 guard 定时器）。
  // 2026-09-27 起拦下时多一步：若是「今日时长用完」，弹家长加时面板——
  // 输对家长密码 + 选加时分钟数 → 余额落盘 → 同一次点击继续完成起播；
  // 取消/输错 → 走原来的 toast 拦截路径（孩子无感差别）。
  let gate = await playbackGate()
  if (gate.blocked && gate.kind === 'quota') {
    const added = await _offerExtend(gate)
    if (added) gate = await playbackGate()   // 重新判定（加时后应放行；仍不够就再拦）
  }
  if (gate.blocked) {
    toast(gate.message)
    throw new Error(gate.message)
  }
  const player = initPlayer()
  const meta = item.media?.metadata || {}
  const isNd = String(item.id || '').startsWith('nd:')
  const sameBook = state.current?.item?.id === item.id && !!player.tracks?.length

  // 同一本书已经在播（或暂停）→ 直接回播放页，**不要**重建会话重播。
  // 老板 2026-09-13：「没缓存的，我刚听的，退出，进历史记录再点它，
  // 卡着播放两次一样感觉，播了 2 秒然后又从头播放」—— 根因就是这个重建：
  // 旧音频还在响（那 2 秒），新会话建好后从（被归零的）位置重新开播 →
  // 听感上就是"播了一次又从头播一次"。
  // 例外：显式传了 startTime（如"已听完需重头听"）时才真的重载。
  if (sameBook && startTime === undefined) {
    toast('继续播放')
    await go('player')
    return
  }
  // 同一本书的 load 还在进行中（用户在装载完成前又点了一下）：别再排一次装载，
  // 直接回播放页等它响。否则第二次 load 会把第一次刚装好的音轨拆掉重来。
  if (state.current?.item?.id === item.id && player._loading) {
    await go('player')
    return
  }

  // 换书前把上一本收尾：关掉旧会话并落盘进度，否则 server 端会话泄漏
  if (state.current && state.current.item?.id !== item.id) {
    try { await player.finish() } catch (_) {}
    // ⚠️ 立刻停掉旧音频：以前只 close 会话，旧音轨会一直响到新书 load 完成
    //（网络 1~3 秒），用户听到"两段声音叠着/先后响" —— 就是那个"卡着"的观感。
    try { await player.stop({ silent: true }) } catch (_) {}
    state.current = null
    updateMini()
  }

  // 冷启动起播提速（老板 2026-09-20 报「历史记录点进去一直等不到声音」）：
  // ① ABS：**砍掉起播前的 getProgress**。ABS 服务端开 session 时自己读
  //    userProgress 定位（PlaybackSessionManager.startSession），已听完自动归 0 ——
  //    和我们先 getProgress 再判 isFinished 完全等价，响应里的 session.startTime
  //    就是它。少一趟网络往返（公网实测 ~50-150ms，弱网更久）。
  // ② ND：进度（getBookmarks+getAlbum）和开会话（getAlbum）互不依赖 → 并行。
  // ③ 章节：/play 的响应里 chapters 是全量自带的（实测 452 条全在），
  //    ND 的 startPlayback 返回的 raw 也是完整 item —— 下面补详情的那次
  //    getItem（ABS 实测 775KB）整趟砍掉。
  let start = startTime
  let session
  if (start === undefined && isNd) {
    const [prog, s] = await Promise.all([
      hub.getProgress(item.id).catch(() => null),
      hub.startPlayback(item.id, 0),
    ])
    start = prog?.currentTime || 0
    // 已听完的书从头开始
    if (prog?.isFinished) start = 0
    session = s
  } else {
    session = await hub.startPlayback(item.id, 0)
    if (start === undefined) {
      // ABS：服务端定位用的进度就在响应里（已听完时服务端自己归 0）
      start = Number(session.raw?.startTime) || 0
    }
  }
  const { sessionId, tracks, duration } = session
  if (!tracks.length) { toast(t('noAudio')); return }

  // 补上带 token 的直链
  const withUrls = tracks.map(t => ({
    ...t,
    url: hub.trackUrl(t.contentUrl, item.id),
    headers: hub.authHeaders(item.id),
  }))

  // 章节：列表接口不返回 chapters，所以优先用条目自带的；没有就用会话响应里的
  // （ABS 的 /play 自带 chapters，ND 的 raw 是完整专辑详情），最后才合成。
  // 不再为补章节单独发 getItem —— 大书 775KB 白拉一趟（冷启动"等不到声音"的一部分）。
  let chapters = item.media?.chapters || []
  if (!chapters.length) {
    chapters = (isNd ? session.raw?.media?.chapters : session.raw?.chapters) || []
  }
  if (!chapters.length) {
    // 章节标题的单位按源取（ND=首，ABS=集）。曾经这里调了一个不存在的
    // chapterUnit() → ReferenceError → playItem 整个中断（0.7.2 引入，审计抓到）。
    const unit = isNd ? '首' : '集'
    chapters = withUrls.map(t => ({
      title: t.title || `第 ${t.index} ${unit}`,
      start: t.startOffset || 0,
      end: (t.startOffset || 0) + (t.duration || 0),
    }))
  }
  const title = meta.title || '未命名'

  state.current = {
    item,
    sessionId,
    tracks: withUrls,
    chapters,
    duration,
    title,
    cover: hub.coverUrl(item.id, { width: 400 }),
    author: meta.authorName || meta.author || '',
    startAt: start,
  }

  // 离线缓存：按集懒查（只查当前要播的那一集）。
  // 老板 2026-09-13 报「全缓存的书点历史记录没反应」——
  // 旧写法把整本书每一集都 stat+getUri 各一次，536 集 = 1072 次原生桥调用，
  // 真机 0.5~3 秒纯等待、期间界面上什么都没发生。播放器换集时按需再查。
  const localResolver = (idx) => localTrackUriLazy(item.id, idx)

  // 乐观导航（老板 2026-10-10 报「点历史记录要卡一下才进播放页」）：
  // session 已到手、书名/封面/音轨表全齐 —— 到这里用户等的是「装载+起播」
  // （真机网络+桥调用 1~3 秒），却还盯着历史列表干等。先 go('player') 让
  // 播放页骨架立刻出来（播放键转圈由 play() 置的 buffering 驱动），装载在后台继续。
  // ⚠️ 只有当前不在播放页才跳：已在播放页（如从选集弹窗连续操作）时跳了会
  // 把页面重渲染一遍，正在听的封面/进度闪一下 —— 反而是倒退。
  if (document.body.dataset.view !== 'player') {
    await go('player')
  }

  // 第一时间补记「继续听」（老板 2026-09-13：播放就该立刻出现在列表最上面，
  // 不能等服务端 items-in-progress 慢慢更新）。
  // 放在 load 之前记，load 失败时在下面 catch 里撤销 —— 只留真正播起来的。
  // 2026-10-10：不再 await —— 导航已前置，这里 3 次串行 Preferences 桥调用
  // （最多 100ms 级）不该再挡在起播前面；失败路径（撤回补记）仍在 catch 里。
  const recordP = recordContinue({
    id: item.id,
    title,
    author: meta.authorName || meta.author || '',
    duration: item.media?.duration || duration || 0,
  }).catch(() => {})
  // ND 专辑被本地隐藏过（用户删过历史）→ 重新收听即解除隐藏，
  // 历史页要让条目回来（P1 §3.3）。故意不 await，不挡起播。
  unhideHistoryEntry(item.id).catch(() => {})

  try {
    await player.load({
      itemId: item.id,
      tracks: withUrls,
      sessionId,
      duration,
      startBookTime: start,
      localResolver,
      notification: {
        title,
        artist: meta.authorName || meta.author || '悦耳',
        album: meta.seriesName || '',
        artworkUrl: hub.coverUrl(item.id, { width: 400 }),
      },
    })
    await player.play()
    // 本地落点记忆（0.17.0 快速起播）：播放真正装载成功后写一份「最近在听」
    // 快照，下次冷启动 hub.restore()（纯本地读）后立刻用它发起即时预热，
    // 不用先等 loadHistory()/libraries() 三个网络请求（warmupFirstContinue 的老路径）。
    // fileTime 必须是「本集内偏移」（与 warmupFirstContinue 的 acc 扫描同口径）——
    // startBookTime 是整本书时间，换算方式与 _trackIndexForBookTime 一致：
    // 累计时长扫描找到落点所在集，减去该集起点。故意不 await（不挡播放路径），
    // 失败静默（这只是预热加速的素材，丢了无非回到老路径）。
    try {
      const cs = state.current
      if (cs && Array.isArray(cs.tracks) && cs.tracks.length) {
        let acc = 0, idx = 0
        const st = Number(start) || 0
        for (let i = 0; i < cs.tracks.length; i++) {
          const d = Number(cs.tracks[i].duration) || 0
          if (st < acc + d || d <= 0) { idx = i; break }
          acc += d
        }
        const tr = cs.tracks[idx]
        const ino = String(tr?.contentUrl?.match(/(?:file\/|\bid=)([^&/?]+)/)?.[1] ?? '').trim()
        if (ino) {
          await store.setJSON(CONFIG_KEYS.lastListenWarm, {
            source: String(cs.item?.id || '').startsWith('nd:') ? 'nd' : 'abs',
            itemId: cs.item?.id || '',
            ino,
            trackIndex: idx,
            fileTime: Math.min(Math.max(0, st - acc), Number(tr?.duration) || Infinity),
            ts: Date.now(),
          })
        }
      }
    } catch (_) {}
  } catch (e) {
    // load/play 失败不能把用户晾在播放页显示"正在播放"却没声音 ——
    // 把状态复位，给出可见的错误提示（"继续听第一本加载不出来"的可见兜底）。
    console.warn('播放加载失败', e)
    try { await player.stop({ silent: true }) } catch (_) {}
    try { await removeContinueLocal(item.id) } catch (_) {}   // 撤回补记，别留假记录
    state.current = null
    updateMini()
    throw new Error('加载失败，请再点一次试试')
  }
  await recordP
}

/** 播放完成后 / 切书时的收尾 */
export async function stopCurrent() {
  await stopListening().catch(() => {})
  if (!state.player) return
  await state.player.stop({ silent: true })
  await state.player.finish()
  state.current = null
  updateMini()
}

// ---------------- 迷你条 ----------------
function updateMini() {
  const mini = $('#mini'), c = state.current, p = state.player
  // data-mini 让 CSS 知道"迷你条显示了"，据此调整内容底部留白
  const hide = () => {
    document.body.dataset.mini = '0'
    mini.classList.add('hidden')
    syncDockHeight()
  }
  if (!c || !p) { hide(); return }
  if (document.body.dataset.view === 'player') { hide(); return }

  mini.classList.remove('hidden')
  document.body.dataset.mini = '1'
  // 封面：无刮削的书 cover 为空，<img src=""> 会显示"破图"图标。
  // 所以先铺一张占位封面，真封面加载成功再盖上去（和书架/搜索页同一套做法）。
  const slot = $('#miniCoverSlot')
  const cov = $('#miniCover')
  if (slot) {
    // 性能（2026-09-13 审计）：原来无条件 remove + insertAdjacentHTML 重建占位封面，
    // 而 updateMini 在每次播放/暂停/缓冲状态变化时都会跑 —— 白建 DOM，
    // 还会让封面图重复解码闪一下。只在"换了一本书"时重建。
    const sig = c.item?.id || c.title || ''
    if (slot._saCoverSig !== sig) {
      slot._saCoverSig = sig
      const old = slot.querySelector('.cover-ph')
      if (old) old.remove()
      slot.insertAdjacentHTML('afterbegin',
        fallbackCover({ title: c.title, cls: 'cover-ph-mini' }))
      cov.onload = () => { cov.style.opacity = '1' }
      cov.onerror = () => { cov.removeAttribute('src'); cov.style.opacity = '0' }
      cov.style.opacity = '0'
      if (c.cover) cov.src = c.cover
    }
  }
  // 文本只在真的变了才写（写 textContent 会失效该节点的渲染缓存）
  const titleEl = $('#miniTitle')
  if (titleEl.textContent !== c.title) titleEl.textContent = c.title
  const t = c.tracks[p.trackIndex]
  const chapter = c.chapters[p.trackIndex]?.title || t?.title || ''
  const sub = p.playing ? '正在播放 · ' + chapter : '已暂停 · ' + chapter
  const subEl = $('#miniSub')
  if (subEl.textContent !== sub) subEl.textContent = sub
  // 图标是 innerHTML 重建（解析 + 重绘），只在播放态翻转时换
  const toggle = $('#miniToggle')
  const wantIcon = p.playing ? 'pause' : 'play'
  if (toggle._saIcon !== wantIcon) {
    toggle._saIcon = wantIcon
    toggle.innerHTML = icon(wantIcon, 17)
  }
  syncDockHeight()
}

/**
 * state.items 是否还能给「当前源 + 当前库」复用（P1 §3.6）。
 * 跨源/跨库的旧缓存一律当作「没有」，读取方自己重拉。
 */
export function cachedLibraryItems() {
  if (!Array.isArray(state.items) || !state.items.length) return []
  if (state.itemsSrc !== hub.active) return []
  if (state.itemsLibraryId !== state.libraryId) return []
  return state.items
}

/**
 * 切换源后让各页拿到正确的"当前库"。
 * state.libraryId 是全局单值 —— 切到另一台服务器时必须重置，
 * 否则书架还拿着上一台的库 id 去请求新服务器（404/空列表）。
 */
async function resetForSourceSwitch() {
  state.libraryId = null
  state.items = []
  state.itemsSrc = null
  state.itemsLibraryId = null
  // 切源 = 直链域名/凭据全变：当前预热作废（不同服务器的 URL，磁盘缓存不命中）
  try { await state.player?.stopWarmup?.() } catch (_) {}
  try {
    state.libraries = await hub.libraries()
    state.libraryId = state.libraries[0]?.id || null
  } catch (_) {
    state.libraries = []
  }
}

export { updateMini, resetForSourceSwitch, warmupFirstContinue }

/**
 * 本地落点即时预热（0.17.0 快速起播任务1）：
 * boot() 里 hub.restore() 完成（纯本地读，无网络）后立刻用本地存的
 * 「最近在听」快照直接发起 warmup —— 不等 libraries()/loadHistory()/getItem
 * 那三个网络请求（warmupFirstContinue 的老路径要串行等它们，弱网下预热
 * 要十几秒后才开始，起播提速的意义打折）。
 *
 * 安全边界（与 warmupFirstContinue 同款，缺一不可）：
 * - 只预热不 play：player.warmup 的既有语义（configure focus:false，不碰焦点）
 * - playbackGate 拦截：孩子到点/额度用完绝不发起网络
 * - warmupEnabled 开关沿用（关了快速起播 = 全部预热都关）
 * - 记录过期（7 天）/缺字段/直链拼不出 → 跳过，全静默
 * - warmupFirstContinue() 照常在其后跑：player.warmup 串行队列后到者赢，
 *   两者目标一致时等于重暖一次（幂等、无害）；换书/切源照旧由判据兜底。
 */
async function warmupFromLocal() {
  try {
    if ((await store.get(CONFIG_KEYS.warmupEnabled, '1')) !== '1') return
    if ((await playbackGate()).blocked) return
    const rec = await store.getJSON(CONFIG_KEYS.lastListenWarm, null)
    if (!isValidLastListen(rec) || !isFreshEnough(rec)) return
    const p = state.player
    if (!p) return
    // 已在播/装载的就是这本 → 无需预热（与 warmupFirstContinue 同判据）
    if ((p.playing || p._wantPlaying) && p.itemId === rec.itemId) return
    // 只处理当前激活源的（别源 URL 域名/凭据全不同，磁盘缓存不命中）
    if (String(rec.itemId || '').startsWith('nd:') !== (hub.active === 'nd')) return
    const plan = buildWarmupPlan(rec, hub)
    if (!plan) return
    await p.warmup(plan)
  } catch (_) { /* 失败全静默：预热是纯增益 */ }
}

// ---------------- 冷启动预热（老板 2026-10-11 拍板：只做预热，不做内网直连）----------------
/**
 * App 启动后在后台对「继续听第一本」做 ExoPlayer 预热：提前拉元数据+首块数据
 * 进插件的磁盘缓存（SimpleCache 100MB LRU）。用户点历史记录/继续听时，正式装载
 * 的 preload 会命中这份磁盘缓存（按 URL 键控）→ 省掉冷启动的握手+元数据+缓冲，
 * 出声从数秒压到接近秒开。
 *
 * 安全边界（每条都要守住，缺一不可）：
 * - 只预热，绝不 play —— 不出声、不占音频焦点（configure 时 focus:false，预热不碰焦点）
 * - 前置等待 playbackGate：孩子额度用完/时段外时绝不发起任何网络+预热
 * - 静音开关：设置项 warmupEnabled，默认开（本机化而非「替老板做决定」的静默行为）
 * - 失败全静默：预热是纯增益，任何异常都不能影响正常播放路径
 * - 正式 load / 换书 / 切源时预热判据作废（player._loadBody / stop / finish 已兜底）
 */
async function warmupFirstContinue() {
  try {
    if ((await store.get(CONFIG_KEYS.warmupEnabled, '1')) !== '1') return
    if ((await playbackGate()).blocked) return   // 孩子 到点/额度用完 → 不发起预热
    const h = await loadHistory()
    const first = h[0]
    if (!first || first.finished) return
    // 已在播/装载的就是这本书 → 无需预热
    const p = state.player
    if (!p) return
    if ((p.playing || p._wantPlaying) && p.itemId === first.id) return
    // 只处理当前激活源在听的（ND 听的预热走 ND 直链，别源历史条目不碰）
    if (String(first.id || '').startsWith('nd:') !== (hub.active === 'nd')) return
    const detail = await hub.getItem(first.id)
    const audioFiles = detail?.media?.audioFiles || []
    if (!audioFiles.length) return
    // 续播落点 → 音轨下标（与 _loadBody 的 _trackIndexForBookTime 同口径）：
    // 累计时长扫描，落点越界（清数据残留/进度写坏）→ 归 0 从头
    let start = Number(
      detail.mediaProgress?.currentTime
      ?? first.raw?.mediaProgress?.currentTime
      ?? first.raw?._progress?.currentTime
      ?? first.pct * 0.01 * (Number(detail.media?.duration) || 0)
      ?? 0
    ) || 0
    if (!(start > 0)) start = 0
    let acc = 0, idx = 0
    for (let i = 0; i < audioFiles.length; i++) {
      const d = Number(audioFiles[i].duration) || 0
      if (start < acc + d || d <= 0) { idx = i; break }   // d<=0：数据缺时长时按顺序兜底
      acc += d
    }
    const track = audioFiles[idx]
    if (!track) return
    const rawId = String(track.ino ?? '').trim()
    if (!rawId) return
    // 落点换算成「本集内偏移」（0.16.1 起随预热下发）：插件 preload 只从文件头
    // 缓冲，不 seek 到落点的话暖的就是没用的头部区段（字节区间 miss = 白暖）。
    // 上限夹到本集时长：进度越界（写坏/清残留）时不给 pre-0 seek 一个荒唐位置。
    const fileTime = Math.min(Math.max(0, start - acc), Number(track.duration) || Infinity)
    const isNd = String(first.id).startsWith('nd:')
    const url = isNd
      ? hub.downloadUrl(first.id, `/rest/stream?id=${encodeURIComponent(rawId)}`)
      : hub.trackUrl(`/api/items/${first.id}/file/${rawId}`)
    if (!url) return
    await p.warmup({
      itemId: first.id,
      url,
      headers: isNd ? null : hub.authHeaders(first.id),
      trackIndex: idx,
      position: fileTime,
    })
  } catch (_) { /* 预热失败静默：不影响任何正常路径 */ }
}

// ---------------- 启动 ----------------
async function boot() {
  // 不再分儿童/成人模式（老板要求取消）；state.mode 保留但恒为 'kid'，
  // 老用户本地存的 mode 值不再读取，避免他们被卡在"成人模式"界面。
  state.mode = 'kid'
  state.kidPin = (await store.get(CONFIG_KEYS.kidPin, '')) || ''

  // 通知静默设置要在启动时重放一次（老板 2026-09-13）：
  // Android 的通知渠道级别只有在 App 主动调用时才更新，重装/清数据后
  // 渠道会回到默认 LOW —— 不重放的话"我明明关了通知怎么又出现了"。
  try {
    if ((await store.get(CONFIG_KEYS.quietNotification, '0')) === '1') {
      const { setNotificationMode } = await import('./lib/notification-prefs.js')
      setNotificationMode('quiet').catch(() => {})
    }
  } catch (_) {}

  // 多源恢复（老板 2026-09-14）：ABS / Navidrome 各自独立登录态，
  // 任何一个登录了就能进主界面；都登录了可以右上角切换。
  const avail = await hub.restore()
  if (avail.length) {
    try {
      state.libraries = await hub.libraries()
      state.libraryId = state.libraries[0]?.id || null
      state.sources = avail
      initPlayer()
      await go('kidhome')
      // 冷启动预热（不阻塞）：对「继续听第一本」提前暖 ExoPlayer，
      // 点历史记录时几乎秒响（老板 2026-10-11 报「第一次打开要缓存好久」）
      // 0.17.0：先用本地落点记忆立刻预热一次（不等网络），warmupFirstContinue
      // 在其后照常跑（串行队列后到者赢，目标一致时幂等重暖无害）。
      warmupFromLocal()
      warmupFirstContinue()
      // Wi-Fi 自动缓存正在听的书（当前集+下一集，0.17.0 任务3，不阻塞）
      import('./lib/autocache.js').then(m => {
        m.autoCacheTick()
        m.watchNetworkForAutoCache()   // 网络恢复到 Wi-Fi 时再触发一轮
      }).catch(() => {})
      // 本机收藏补齐到 ABS 服务器：用户若在 ABS 后台补了 update 权限，
      // 之前只能存本机的收藏会自动同步过去（失败就算了，不打扰用户）
      syncToServer(hub.abs).catch(() => {})
    } catch (e) {
      // 拉库失败 ≠ 没登录（老板 2026-09-15「假按钮」根因之一）：本机明明存着
      // 两个绿✓，却因为一次网络失败被静默丢回登录页，用户完全不知道为什么。
      // 现在必须说出来：是「服务器连不上」，不是「要重新登录」。
      console.warn('恢复会话失败，回登录页', e)
      await go('login')
      // 文案直接用 e.message（friendlyNetError 已经是人话，再加前缀会变成
      // 「服务器连不上：连不上服务器：…」这种叠字，实测踩到）
      setTimeout(() => toast((e?.message || '网络异常') + '（登录信息还在，恢复网络后点「进入悦耳」）'), 400)
    }
  } else {
    await go('login')
  }

  // 回前台状态对账（老板 2026-09-20 报「暂停后别的 App 一放，悦耳自己出声、
  // 控制器管不住」）：JS 认为已暂停时，插件原生层可能被自动恢复还在播（部分情况
  // 不广播事件）。用户切回悦耳的那一刻问一次原生真值，真在播就立刻压停 + 落进度。
  // §4.8（2026-10-12）：改用 permissions.js 的 onAppResume —— 它除了
  // visibilitychange 还监听 Capacitor 的 resume 事件（部分 Android WebView
  // /MIUI/EMUI 回前台只发 resume 不发 visibilitychange），两路都触发时幂等。
  onAppResume(() => {
    try { state.player?.reconcilePaused?.() } catch (_) {}
    // 跨天回前台：先按自然日结算昨夜的计时（绝不把残留算进今天配额），再重判闸门
    flush().catch(() => {})
    // 到点自停时弹出的「家长确认」若隔夜还留着，自动取消，避免第二天被昨天的弹窗卡住
    const lock = $('#lock')
    if (lock?.dataset.day && lock.dataset.day !== todayKey()) $('#lockCancel')?.click()
    // 回前台对账（0.17.0 任务3）：Wi-Fi 下顺手补当前集+下一集的离线缓存
    import('./lib/autocache.js').then(m => m.autoCacheTick()).catch(() => {})
  })

  // 闪屏至少在屏幕上待一会儿，避免闪一下就跳走
  setTimeout(() => $('#boot')?.classList.add('hidden'), 420)
}

// ---------------- 视图注册 ----------------
route('login', async (root) => {
  const { renderLogin } = await import('./views/login.js')
  document.body.dataset.view = 'login'
  await renderLogin(root)
})

route('kidhome', async (root) => {
  document.body.dataset.view = 'kidhome'
  await renderShelf(root)
})

route('player', async (root) => {
  document.body.dataset.view = 'player'
  await renderPlayer(root)
})

route('search', async (root, params) => {
  document.body.dataset.view = 'search'
  // ⚠️ 必须把 params 传下去！原来写成 renderSearch(root)，
  // 导致语音说完书名跳过来时 params.q 丢失 → 第一次不搜索、要说第二次才出结果。
  await renderSearch(root, params)
})

route('settings', async (root) => {
  document.body.dataset.view = 'settings'
  await renderSettings(root)
})

// 收听统计（家长用，入口在设置页）
route('stats', async (root, params) => {
  document.body.dataset.view = 'stats'
  const { renderStats } = await import('./views/stats.js')
  await renderStats(root, params)
})

// 关于页：版本/权限/服务器信息
route('about', async (root) => {
  document.body.dataset.view = 'about'
  await renderAbout(root)
})

// 家长设置（需要家长密码）：进度口径、触感、统计、服务器
route('parents', async (root) => {
  // 密码防护放在 route 层（老板 2026-09-13：只有家长设置要密码，其它设置项不要）。
  // 为什么不能只拦入口按钮：统计页的「返回」也 go('parents')，只拦按钮会被绕过。
  // _parentUnlockedAt：本次解锁的有效期（进入后 10 分钟内不再重复要密码，
  // 否则在家长设置里点每一项都要输一次；离开 App 由进程结束自然失效）。
  if (state.kidPin && !(Date.now() - (state._parentUnlockedAt || 0) < 600000)) {
    if (!(await requireParentPin())) return false
    state._parentUnlockedAt = Date.now()
  }
  document.body.dataset.view = 'parents'
  const { renderParent } = await import('./views/parents.js')
  await renderParent(root)
})

// 我的收藏（心形按钮加的收藏在这里看）
route('favorites', async (root) => {
  document.body.dataset.view = 'favorites'
  const { renderFavorites } = await import('./views/favorites.js')
  await renderFavorites(root)
})

// 专辑详情（Navidrome）：点专辑不直接连播，进来看歌曲列表自己选（老板 2026-09-14）
route('album', async (root, params) => {
  document.body.dataset.view = 'album'
  const { renderAlbum } = await import('./views/album.js')
  await renderAlbum(root, params)
})

// 歌手页（Navidrome）：播放页点歌手名进来，看他的全部作品（老板 2026-09-17）
route('artist', async (root, params) => {
  document.body.dataset.view = 'artist'
  const { renderArtist } = await import('./views/artist.js')
  await renderArtist(root, params)
})

// 歌单（Navidrome）：列表 + 详情（老板 2026-09-14，方案 A：首页三入口之一）
route('playlists', async (root) => {
  document.body.dataset.view = 'playlists'
  const { renderPlaylists } = await import('./views/playlists.js')
  await renderPlaylists(root)
})

route('playlistDetail', async (root, params) => {
  document.body.dataset.view = 'playlistDetail'
  const { renderPlaylistDetail } = await import('./views/playlists.js')
  await renderPlaylistDetail(root, params)
})

// 历史记录（完整收听历史；首页只露 3 条预览，入口按钮进来）
route('history', async (root) => {
  document.body.dataset.view = 'history'
  const { renderHistory } = await import('./views/history.js')
  await renderHistory(root)
})

// 离线缓存管理
route('cache', async (root) => {
  document.body.dataset.view = 'cache'
  const { renderCache } = await import('./views/cache.js')
  await renderCache(root)
})

// ---------------- 全局事件 ----------------
window.addEventListener('DOMContentLoaded', () => {
  initHaptics().catch(() => {})
  // 显示偏好（语音按钮显隐等）：要赶在第一个视图渲染前生效，boot 阶段异步读一次。
  // 极端时序下（偏好还没读完就渲染）按钮会先显示、读到后再隐藏 —— 可接受，
  // 因为绝大多数情况 Preferences 读取得比书架接口快。
  import('./lib/ui-prefs.js').then(m => m.loadUiPrefs()).catch(() => {})
  // dock 高度自动同步（内容留白与 FAB 都依赖 --dock-h）
  watchDock()
  window.addEventListener('resize', syncDockHeight)
  window.addEventListener('orientationchange', syncDockHeight)

  // 静态图标：迷你条三个按钮 + 启动闪屏（index.html 里只留空容器，图标由这里注入）
  $('#miniPrev').innerHTML = icon('prev', 19)
  $('#miniNext').innerHTML = icon('next', 19)
  $('#miniToggle').innerHTML = icon('play', 17)
  const bg = $('#bootGlyph')
  if (bg) bg.innerHTML = icon('headphones', 66)

  // 迷你条交互
  $('#miniToggle').addEventListener('click', e => { e.stopPropagation(); state.player?.toggle() })
  $('#miniPrev').addEventListener('click', e => { e.stopPropagation(); state.player?.prevTrack() })
  $('#miniNext').addEventListener('click', e => { e.stopPropagation(); state.player?.nextTrack() })
  $('#mini').addEventListener('click', () => go('player'))

  // 语音（页面内各自绑定更精确的 handler；这里是兜底）
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-voice]')
    if (!btn || btn._saBound) return
    btn._saBound = true
    openVoiceOverlay({ onSearch: (q) => go('search', { q }) })
  })

  // 恢复睡眠定时（若之前设过且 WebView 被系统回收过，重建后定时仍生效）
  import('./lib/sleep.js').then(m => m.restoreSleepTimer()).catch(() => {})

  boot()
})
