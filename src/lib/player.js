/**
 * 播放引擎封装
 * - 原生（iOS/Android）：@capgo/capacitor-native-audio，走系统原生播放器
 *   → 后台播放 + 锁屏/通知栏控制（iOS: MPNowPlayingInfoCenter / Android: MediaSession）
 * - 浏览器：退回 HTML5 Audio + MediaSession API（开发调试用，不影响真机）
 *
 * 重要（Android 后台播放）：光配置 backgroundPlayback 不够，必须自己起前台服务。
 * 见 android/.../PlaybackService.java，由 native.js 调用。
 */

import { NativeAudio } from '@capgo/capacitor-native-audio'
import { registerPlugin } from '@capacitor/core'

/**
 * Android 前台服务桥（自定义原生插件，见 android/.../PlaybackServicePlugin.java）
 * 插件不提供前台服务，但 Android 8+ 后台播放必须有它，否则锁屏几分钟后音频被系统杀掉。
 */
const ForegroundService = registerPlugin('ForegroundService')

function isNative() {
  try { return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) } catch (_) { return false }
}

function platform() {
  try { return window.Capacitor?.getPlatform?.() || 'web' } catch (_) { return 'web' }
}

/** 起/停前台服务（Android 专用；iOS 靠 UIBackgroundModes=audio，无需此步） */
async function fgStart(title, text) {
  if (platform() !== 'android') return
  try { await ForegroundService.start({ title: title || '悦耳', text: text || '正在播放' }) } catch (e) { console.warn('前台服务启动失败', e) }
}
async function fgStop() {
  if (platform() !== 'android') return
  try { await ForegroundService.stop({}) } catch (_) {}
}

/**
 * BookPlayer 管理"一本有声书"：多音轨顺序播放 + 书级时间轴
 *
 * 书级时间轴（ABS 的 currentTime 就是全书累计秒数）：
 *   fileTime = bookTime - tracks[i].startOffset
 *   bookTime = tracks[i].startOffset + fileTime
 */
export class BookPlayer {
  constructor({ onTime, onState, onTrackChange, onEnd, onBeforeAdvance, onBookEnd, onGhostPause } = {}) {
    this.onTime = onTime || (() => {})
    this.onState = onState || (() => {})
    this.onTrackChange = onTrackChange || (() => {})
    this.onEnd = onEnd || (() => {})
    // 压停幽灵播放（focus-guard / ghost-guard）后回调：app.js 用它把被自动恢复期间
    // 消耗掉的时间落一次库，别让进度悄悄漂移
    /** 压停「原生在播、用户意图是暂停」的幽灵播放后回调（app.js 用它落一次进度） */
    this.onGhostPause = typeof onGhostPause === 'function' ? onGhostPause : null
    /**
     * 「本集播完、即将进入下一集」前的拦截钩子（睡眠定时"听完 N 集/首后停"用，2026-09-16）。
     * 返回 true = 停在这里（不再推进下一集）。
     * 为什么不放在 onTrackChange 里判断：那样下一集已经开始播了才暂停，
     * 用户会听到"下一集刚出声就被掐掉"的一下。
     * 由 app.js 注入（避免 lib/player.js 反向依赖 sleep 模块）。
     */
    this.onBeforeAdvance = typeof onBeforeAdvance === 'function' ? onBeforeAdvance : null
    /**
     * 「整本书/整张专辑播完」钩子（2026-09-16 第 4 轮审计补）。
     * 用途：睡眠定时的剩余计数必须在这里**静默清零**。否则一本书听完了
     * （播放本来就停了），残留的计数会跟着用户去看的下一本书 —— 表现为
     * "在新书刚听 1 集就被莫名暂停"。
     */
    this.onBookEnd = typeof onBookEnd === 'function' ? onBookEnd : null

    this.itemId = null
    this.sessionId = null
    this.tracks = []
    this.duration = 0
    this.trackIndex = 0        // 当前音轨下标（0-based，对应 this.tracks）
    this.rate = 1
    this.playing = false
    this.currentBookTime = 0
    this._listeners = []
    this._audio = null          // 浏览器回退用
    this._ticker = null
    this._lastSyncAt = 0
    this._timeListened = 0      // 距上次上报的收听秒数
    this.assetPrefix = 'sa-'
    this._endedFired = false
    this.notification = null    // { title, artist, album, artworkUrl }
    this._volume = 1
    this._volumeCap = 1         // 家长音量上限（load 时读一次，之后每次装轨都再套一遍）
    this._lastVolumeSent = null // 已下发到原生层的音量值（null = 未知，需重发）。见 _applyNativeVolume
    // 播放模式（老板 2026-09-14：「单曲循环、顺序播放、乱序播放」）
    //   'order'  顺序播放（默认，播完一集接下一集，最后一集结束）
    //   'repeat' 单曲循环（当前这一首/集反复）
    //   'shuffle' 乱序播放（自动接下一首时随机选一首，避开当前这首）
    // 只对 ND 暴露 UI，ABS 保持原有的顺序行为（默认值即 'order'）。
    this.playMode = 'order'
    this._nativeTicker = null   // 原生兜底心跳（保证进度写回 ABS）
    this._playingAssetIdx = null // 原生层当前真正在播的 asset 下标（换轨时据此清理旧音轨）
    this._loadedIdx = new Set()  // 原生层当前已 preload 的音轨下标（保证同一时刻只留一条）
    // ---- 播放健壮性状态（"点了播不出来 / 点几下卡卡的"根因治理，见 play()）----
    this._wantPlaying = false    // 用户意图（连点时以它为准，不用可能滞后的 this.playing）
    this._chain = Promise.resolve() // play/pause 串行队列：原生调用不允许交叉
    this._starting = false       // 已发出 play、但还没收到 STATE_PLAYING 的窗口
    this._startDeadline = 0      // 该窗口的截止时间（超过就不再容忍"未播"事件）
    this._startWatchdog = null   // 启动看门狗定时器（play 后从未出声 → 自愈）
    this._watchdogFired = false
    this._lastTimeEventAt = 0    // 最后一次收到 currentTime 事件的时间
    this.buffering = false       // 正在缓冲（UI 显示加载态，而不是装作在播）
    this._loading = false        // load() 进行中（装载完成前 toggle/seek 一律忽略，防止与装载竞争）
    this._loadChain = Promise.resolve() // load 串行队列：上一次装载（含清理）完成后才开始下一次
    // ---- 冷启动预热（2026-10-11，老板拍板：不做内网直连，只做预热）----
    // 预热的 assetId 用独立前缀 'pre-'（_assetId 用 'sa-'，_indexFromAssetId 只认 'sa-'）
    // → 预热轨的所有残留事件（currentTime/complete）都会被现有过滤直接丢掉，零侵入。
    this.warmPrefix = 'pre-'
    this._warmBookId = null       // 当前预热的是哪本书（换书/切源时失效判据）
    this._warmTrackIdx = null
    this._warmPos = null          // 预热缓冲的字节落点（fileTime 秒）——暖错区间=白暖（0.16.1 修）
    this._warmIdxPromise = null   // 防并发：同一时刻最多一个预热在进行
    this._startT0 = null          // 起播计时起点（play() 置位，首条 currentTime 结算）
    this.lastStartLatencyMs = null // 上次起播耗时 play()→首条 currentTime（关于页展示）
    /**
     * 家长管控兜底闸门（2026-09-27）：`async () => boolean`，由 app.js 注入。
     * toggle() 在「当前没在播、意图也不是播放」时先问它 —— 拦下即不开播，
     * 并顺带由它弹家长加时面板。为什么不在 player 里直接 import parental.js：
     * lib 层不该反向依赖 app 的 UI 流程（同 onBeforeAdvance 的做法）。
     */
    this._saGate = null
  }

  /**
   * 串行化原生调用。
   *
   * 为什么必须：连点播放键时，toggle() 里若读可能滞后的 this.playing，
   * 会交错发出 play/pause/play，原生层按到达顺序执行，
   * 结果就是"卡卡的、一声一声的"（声音刚起就被下一条 pause 掐掉）。
   */
  _enqueue(fn) {
    const run = this._chain.then(fn, fn)
    this._chain = run.then(() => {}, () => {})
    return run
  }

  /** 我们的音频会话参数（配置/re配置都用这一份，避免两处不一致） */
  static sessionOptions() {
    return {
      // ⚠️ background 必须为 false！
      // 插件（8.4.25）在 Android 上收到 background=true 会执行
      //   audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION)
      // MODE_IN_COMMUNICATION 会让系统把输出当成"通话音频"，从而绕开
      // A2DP 蓝牙耳机、强制走听筒/外放 —— 这正是"连了蓝牙却外放"的 Android 根因。
      // 后台播放不依赖它：Android 侧由我们自己的 PlaybackService 前台服务保证，
      // iOS 侧由 Info.plist 的 UIBackgroundModes=audio 保证。
      background: false,
      // backgroundPlayback 必须保持 true：Android 上它是「切后台不自动暂停」的开关
      // （NativeAudio.handleOnPause 里靠它 return）。它不会改音频模式，安全。
      backgroundPlayback: true,
      showNotification: true,     // 锁屏/通知栏控制
      focus: true,
      ignoreSilent: true,         // iOS 静音键下也出声（儿童场景必要）
    }
  }

  /**
   * 重新声明音频会话类别。
   *
   * 为什么必须做：语音识别插件（@capgo/capacitor-speech-recognition）在 iOS 上
   * 用完后会把 AVAudioSession 留成
   *     .playAndRecord + .defaultToSpeaker + mode .measurement
   * 而 native-audio 的 play() 内部只调 setActive(true)，**不会重设 category**
   * → 播放沿用 .playAndRecord(+defaultToSpeaker)，把声音强制送到扬声器，
   *   蓝牙 A2DP 通道被绕过。表现就是"明明连着蓝牙耳机却走外放"。
   *
   * 所以在每次语音会话结束后、以及每次开始播放前，重新 configure 一次。
   */
  static async reassertSession() {
    if (!isNative()) return
    try { await NativeAudio.configure(BookPlayer.sessionOptions()) } catch (_) {}
  }

  /**
   * 放弃音频焦点（仅 Android）。
   *
   * 为什么必须做（老板 2026-09-20 报「悦耳暂停后，用别的软件放音频，悦耳自己又响起来」的**根因**）：
   * 插件的 Android 实现在 `onAudioFocusChange` 里自己维护 resumeList —— 收到
   * AUDIOFOCUS_LOSS_TRANSIENT 就 pause 并记住，焦点回来（AUDIOFOCUS_GAIN）就
   * **自动 resume()**，全程不问 JS（NativeAudio.java:137）。
   * 而我们的 `pause()` 只下发 pause、**焦点一直握着** → 用户暂停后焦点仍在悦耳手里，
   * 别的 App 结束播放释放焦点时插件收到 GAIN → 自行续播 = 幽灵出声、UI 还以为在暂停。
   *
   * 正确姿势（Android 官方建议）：**不播的时候不该持焦点**。暂停即放弃，
   * 下次 play() 会经 reassertSession()/configure(focus:true) 重新申请。
   * 这样暂停期间根本收不到 GAIN 回调，插件无从自动恢复。
   *
   * 用插件自己的 configure 参数实现（不 patch 第三方编译产物）；
   * iOS 无焦点概念（会话由系统管理），不动，避免干扰 AVAudioSession。
   */
  static async releaseAudioFocus() {
    if (!isNative() || platform() !== 'android') return
    try { await NativeAudio.configure({ ...BookPlayer.sessionOptions(), focus: false }) } catch (_) {}
  }

  // ---------- 初始化 ----------
  /**
   * 冷启动清理：把原生层可能「残留还在播」的音轨彻底停掉。
   *
   * 为什么必须做（老板 2026-09-20 报：
   *  「不放 ABS 了，下次打开手机上别的音频软件，会自动播放 ABS；界面上还没有
   *   播放控制器，也不知道在播哪个，只能后台划走把它关了」）：
   *
   * 两条**源码级**路径会导致「原生层在播 + JS 侧完全不知情」：
   *   ① 插件 Android 侧自己维护 resumeList：别的 App 抢音频焦点
   *      (AUDIOFOCUS_LOSS_TRANSIENT) → 插件 pause 并记住；焦点回来
   *      (AUDIOFOCUS_GAIN) → **插件自己 resume()**，全程不通知 JS
   *      （NativeAudio.onAudioFocusChange）。用户以为被打断了，它却自己接上。
   *   ② WebView 被系统回收（后台久置内存压力）→ 原生 PlaybackService 里的
   *      播放器和通知还活着，JS 世界从零开始（state.current=null）→
   *      没有迷你条、播放页也不知道播的是什么 = 「没界面、有声音、不知在播啥」。
   *
   * 探针已验证（/tmp/probe_residual.mjs 同款手法）：init() 后 JS 侧
   * playing=false / tracks=[]，而原生层仍有 asset 处于 playing。
   *
   * 修法：App 初始化播放器时调 `deinitPlugin()` —— 插件里唯一能一次做完
   * 「停全部音轨 + 清通知 + release mediaSession + 释放音频焦点」的原子操作
   * （NativeAudio.java:1496）。**只清残留，不碰会话**：之后用户点的播放照旧。
   * 失败不抛（老版本插件可能没这个方法），静默降级。
   */
  async purgeResidualPlayback() {
    if (!isNative()) return
    try {
      if (typeof NativeAudio.deinitPlugin === 'function') {
        await NativeAudio.deinitPlugin()
        this._purged = true
      }
    } catch (_) { /* 插件不支持就跳过，不影响正常播放 */ }
    // 本地状态一并归零：避免后续收到残留事件时误判成「正在播」
    this._wantPlaying = false
    this._starting = false
    this.buffering = false
    this.playing = false
  }

  async init() {
    // 幂等 + 可等待：init 里的 deinitPlugin 必须在任何装载/播放**之前**跑完，
    // 否则冷启动用户手快时（WebView 恢复后立刻点历史记录）会出现
    // 「刚 preload 好的音轨被紧接着的 deinitPlugin 停掉」→ 点了**一直等不到声音**
    // （老板 2026-09-20 报的第二个问题，冷启动尤其容易撞）。
    // 所以 load()/play() 都先 await 这个 promise；重复调用只跑一次。
    if (this._initPromise) return this._initPromise
    this._initPromise = this._init()
    return this._initPromise
  }

  async _init() {
    if (isNative()) {
      // 先清残留再注册监听：顺序反了的话，残留音轨抛出的 playbackState/currentTime
      // 事件会先被我们收下，把 UI 带进「正在播放」的错觉。
      await this.purgeResidualPlayback()
      try {
        // ⚠️ 冷启动时 **不申请音频焦点**（focus:false）：
        // 插件只要持有焦点，别的 App 用完释放焦点就会回调 GAIN → 插件自动 resume
        // = 幽灵出声（老板 2026-09-20 报）。此刻我们本来就什么都没播，
        // 没理由握焦点；真正开播时 play() 会经 reassertSession() 重新申请。
        await NativeAudio.configure({ ...BookPlayer.sessionOptions(), focus: false })
      } catch (e) { console.warn('NativeAudio.configure 失败', e) }

      if (NativeAudio.addListener) {
        try {
          const l1 = await NativeAudio.addListener('currentTime', (ev) => this._onNativeTime(ev))
          const l2 = await NativeAudio.addListener('playbackState', (ev) => this._onNativeState(ev))
          const l3 = await NativeAudio.addListener('complete', (ev) => this._onTrackEnd(ev))
          this._listeners = [l1, l2, l3].filter(Boolean)
        } catch (e) { console.warn('NativeAudio 监听注册失败', e) }
      }
    }
    this._initDone = true
  }

  get isNativeEngine() { return isNative() }

  // ---------- 装载一本书 ----------
  /**
   * @param {object} opts
   *   itemId, tracks[], sessionId, duration, startBookTime, notification{title,artist,album,artworkUrl}
   */
  async load(opts) {
    // 串行化：playItem 里换书时会先 finish 再 load，用户连点时可能两次 load 交叠。
    // 交叠的后果是两次 preload/_keepOnly 交叉执行 —— 轻则白装一条音轨，
    // 重则第二条把第一条清理掉导致「点了没反应」。排队执行，后者等前者做完。
    const run = this._loadChain.then(() => this._loadInner(opts), () => this._loadInner(opts))
    this._loadChain = run.then(() => {}, () => {})
    return run
  }

  async _loadInner({ itemId, tracks, sessionId, duration, startBookTime = 0, notification, localMap = null, localResolver = null }) {
    this._loading = true
    try {
      // 冷启动竞态（老板 2026-09-20「点了等不到声音」）：init 还没跑完就装载，
      // 会让 init 里的 deinitPlugin 把刚装好的音轨停掉。等 init 收尾。
      try { await this.init() } catch (_) {}
      await this._loadBody({ itemId, tracks, sessionId, duration, startBookTime, notification, localMap, localResolver })
    } finally {
      this._loading = false
    }
    return this
  }

  async _loadBody({ itemId, tracks, sessionId, duration, startBookTime = 0, notification, localMap = null, localResolver = null }) {
    // 冷启动预热作废，必须赶在任何 await 之前：预热串行队列可能正拿着
    // _warmupInner 的同步检查（playing/_loading 全 false）往前走，这一刻
    // 先同步判死预热判据，间隙里用户点播 → load 排队 → 预热继续把 pre-0
    // 装上也不会被误登记成「可用预热」（_warmupInner 完成后会复查判据）。
    this._warmBookId = null
    await this.stop({ silent: true })
    // 加载前把「上次被杀时残留的播放意图」清干净：
    // App 被杀时 _wantPlaying 可能还是 true，重开后这里不清，
    // 第一条"未在播"事件就会走进 _resolveRealPause 把 UI 卡在缓冲态。
    this._wantPlaying = false
    this._starting = false
    this.buffering = false
    this.itemId = itemId
    this.tracks = tracks || []
    // 本地缓存映射 { idx: file:// URI }。有缓存的集优先离线播放（不联网也能听），
    // 没缓存的集自动回落到在线流 —— 混着用也没问题。
    // ⚠️ 必须直接赋值，不能 `|| this.localMap`：换书时若新书没传 localMap，
    // 会继承上一本的映射，把 A 书的本地文件当成 B 书的音轨加载。
    this.localMap = localMap || {}
    // 懒解析器（老板 2026-09-13）：本地缓存按集现查，替代"整本书一次查完"的
    // localMap —— 536 集的书旧路径要 1072 次原生桥调用。两者都给时优先 lazy。
    this._localResolver = typeof localResolver === 'function' ? localResolver : null
    this.sessionId = sessionId || null
    this.duration = duration || this.tracks.reduce((a, t) => a + (t.duration || 0), 0)
    this.notification = notification || null
    this._endedFired = false
    this._timeListened = 0
    this._lastSyncAt = Date.now()

    // 家长音量上限（老板 2026-09-14 报「音量限制这个功能你检查下生效没」）：
    // 原实现只在 setVolume() 里封顶，而装书/开播**从不主动设音量** ——
    // _volume 初始 1、原生播放器默认 100%，所以只要孩子不碰音量条，
    // 上限就完全没作用。这里在 load 时读一次上限并立刻应用。
    // 注意：只写 _volumeCap，**不动 _volume** —— 用户想要的音量与家长上限是
    // 两个独立值，封顶在 _effectiveVolume() 里做（否则家长取消上限后音量回不来）。
    this._volumeCap = 1
    try {
      const { volumeCap } = await import('./parental.js')
      this._volumeCap = (await volumeCap()) || 1
    } catch (_) { this._volumeCap = 1 }

    // 审计加固（2026-09-13）：恢复落点合法性校验，必须在 _trackIndexForBookTime 之前做 ——
    // 它遇到 NaN 会一路 false 走到末轨、遇到越界进度会返回不存在的位置。
    // 服务器进度可能越界（currentTime ≥ 总时长：清数据残留 / 上次进度写坏），
    // 越界的表现就是"加载后一动不动"或瞬间 complete。非法落点 → 归零从头播。
    const total = this.tracks.reduce((s2, t2) => s2 + (t2.duration || 0), 0)
    if (!(typeof startBookTime === 'number' && Number.isFinite(startBookTime)
          && startBookTime > 0 && startBookTime < total)) {
      startBookTime = 0
    }
    let idx = this._trackIndexForBookTime(startBookTime)
    // 恢复位置的"结尾贴齐"：如果落点在这一集最后 5 秒内、且还有下一集，
    // 直接对齐到下一集开头。
    // 为什么：进度回写最多滞后 ~10 秒（心跳 3s + 节流 10s），在某一集临近结尾时
    // 退出 App，存下来的位置就是"该集最后几秒"。恢复时忠实定位 → 播不到 1 秒
    // 就 complete 自动跳下一集 —— 用户看到的就是"一回来直接到这集最后边"。
    // 主流播放器（Audible/微信读书）同样在恢复时做尾部对齐。
    // ⚠️ 只在 load（恢复/续播）路径做，seek() 不做 —— 用户手动拖到最后几秒必须尊重。
    let loadIdx = idx
    let loadFileTime = Math.max(0, startBookTime - (this.tracks[idx]?.startOffset || 0))
    const trackDur = this.tracks[idx]?.duration || 0
    if (trackDur > 0 && loadFileTime > trackDur - 5 && idx < this.tracks.length - 1) {
      loadIdx = idx + 1
      loadFileTime = 0
    }
    // 落点所在音轨必须真实存在（防御 idx 越界）
    if (loadIdx < 0 || loadIdx >= this.tracks.length) { loadIdx = 0; loadFileTime = 0 }
    this.trackIndex = loadIdx
    this.currentBookTime = (this.tracks[loadIdx]?.startOffset || 0) + loadFileTime

    if (this.isNativeEngine) {
      await this._nativeLoadTrack(loadIdx, loadFileTime)
    } else {
      await this._webLoadTrack(loadIdx, loadFileTime)
    }
    this._emitTime()
    return this
  }

  /** 开始播放（首次由用户手势触发，iOS 才允许出声） */
  async play() {
    return this._enqueue(async () => {
      this._wantPlaying = true
      this._starting = true
      this._startDeadline = Date.now() + 15000   // 容忍窗口：远程音频冷启动 + 弱网缓冲
      this._startT0 = Date.now()                 // 起播耗时埋点：首条 currentTime 结算（关于页展示）
      try {
        if (this.isNativeEngine) {
          // iOS：语音识别插件会残留 .playAndRecord + .defaultToSpeaker 会话，
          // 播放前必须把类别抢回 .playback，否则声音被强制送扬声器（蓝牙耳机失效）。
          await BookPlayer.reassertSession()
          // Android：先占住前台服务，否则切后台会被系统掐音频
          await fgStart(this.notification?.title, this.notification?.artist)
          // ⚠️ 必须显式传 time！
          // 插件 play() 的 time 默认是 0（iOS: `call.getDouble(Constant.Time) ?? 0`，
          // Android: `call.getDouble(TIME, 0.0)`），不传就会把播放位置重置到 0。
          // 选章节/拖进度条/从暂停恢复都会因此被"弹回开头"——这就是
          // 「选集点了没用」「历史记录没更新」的共同根因。
          const fileTime = this._fileTimeFor(this.trackIndex)
          await NativeAudio.play(this._playArgs(this._assetId(this.trackIndex), fileTime))
          this._playingAssetIdx = this.trackIndex
        } else if (this._audio) {
          // 2026-10-10：web 引擎分支 —— play() 的 Promise 在音频真正出声前挂起
          // （缓冲期间），所以**乐观置位必须放 await 之前**（和原生分支一致），
          // 否则缓冲期间 UI 无任何反馈；且成功后回到主体又把 buffering=true
          // 盖回去，play 事件监听器清掉的 buffering 会被复活（审计抓到的真 bug）。
          this.playing = true
          this.buffering = true
          try {
            await this._audio.play()
          } catch (e) {
            // play 失败（源不支持/网络断/自动播放策略拒绝）必须把起播缓冲收掉，
            // 并 return —— 否则下面的乐观置位会把复位整个盖回去（转圈永不消失）。
            console.warn('play 失败', e)
            this.buffering = false
            this.playing = false
            this._wantPlaying = false
            this._starting = false
            this._startT0 = null
            this.onState({ state: 'error', isPlaying: false, reason: 'play-failed' })
            return
          }
          // web 引擎：await play() 在真正出声时才 resolve，此时缓冲已结束 ——
          // 直接 return 跳过下方原生分支的乐观置位（否则会把 play 事件监听器
          // 刚清掉的 buffering 又置回去，转圈永不消失）。
          this.lastStartLatencyMs = Date.now() - (this._startT0 || Date.now())
          this._startT0 = null
          this._starting = false
          return
        }
      } catch (e) {
        // play 调用失败（asset 没装上/被系统打断）：重装一条再试一次。
        // 之前失败只打日志，用户看到的就是"点了没反应"。
        console.warn('play 失败，重装音轨重试', e)
        try {
          await this._nativeLoadTrack(this.trackIndex, this._fileTimeFor(this.trackIndex))
          const fileTime2 = this._fileTimeFor(this.trackIndex)
          await NativeAudio.play(this._playArgs(this._assetId(this.trackIndex), fileTime2))
          this._playingAssetIdx = this.trackIndex
        } catch (e2) {
          this._starting = false
          this._startT0 = null
          this.buffering = false
          this.playing = false
          this.onState({ state: 'error', isPlaying: false, reason: 'play-failed' })
          throw e2
        }
      }
      // 乐观置位：声音起没起以原生 playbackState 事件为准；
      // 网络音频冷启动要缓冲几秒，期间 UI 不该显示"已暂停"（那是"没按上"的观感来源）
      this.playing = true
      // 起播缓冲可见（老板 2026-10-10 报「点播放后等一会儿才响、不知在干嘛」）：
      // 远程音轨 ExoPlayer 要先拉一段数据才出声，插件又不发缓冲事件给 JS ——
      // 这里主动置 buffering=true（播放键变转圈），收到**第一条 currentTime 事件**
      // （_onNativeTime 里更新 _lastTimeEventAt 处）或 isPlaying 反查为真时才清掉。
      // 本地缓存/秒回的音轨首条事件几十毫秒就到，转圈一闪而过无感。
      this.buffering = true
      this.onState({ state: 'buffering', isPlaying: true, reason: 'starting' })
      this._startWebTickerIfNeeded()
      this._startNativeTicker()
      // 启动看门狗：如果到 _startDeadline 还没收到任何 currentTime 事件
      // （原生层从未真正出声），执行自愈 —— 清插件磁盘流缓存后整体重载重试。
      // 场景：App 被杀时 ExoPlayer 的磁盘流缓存（getCacheDir()/media）留下损坏条目，
      // 重开后同一本书的同一集永远缓冲不出来 —— 表现为「继续听第一本一直正在播放
      // 却加载不出来，其它书都正常」。清缓存 + 重载能救回来。
      this._watchdogRechecks = 0   // 新一次起播，反查配额重置
      this._armStartWatchdog()
    })
  }

  /**
   * 启动看门狗：play() 后若 _startDeadline 内连一次 currentTime 都没收到，
   * 说明原生层从未真正出声（不是慢，是卡死）。执行两级自愈：
   *   1) 清掉插件的磁盘流缓存（App 被杀时可能留下损坏的 SimpleCache 条目，
   *      之后的每次 preload 都会命中坏缓存 → 永远缓冲中）
   *   2) 整体重载当前轨再 play 一次
   * 自愈成功/失败都向 UI 发状态，绝不无限循环（只试一轮）。
   */
  _armStartWatchdog() {
    if (!this.isNativeEngine) return
    clearTimeout(this._startWatchdog)
    this._watchdogFired = false
    this._startWatchdog = setTimeout(async () => {
      if (this._watchdogFired || !this._wantPlaying) return
      // 收到过时间事件 = 真的在播，看门狗无事可做
      if (this._lastTimeEventAt && Date.now() - this._lastTimeEventAt < 5000) return
      // ⚠️ 2026-10-10 审计：currentTime 事件在后台/锁屏时不投递（_startNativeTicker
      //   注释自认）——「很久没收到事件」≠「从未出声」。开播后 12s 内切后台，回前台
      //   定时器恢复即触发本看门狗，把正在正常播放的 asset 杀掉重载（声音中断+进度回跳）。
      //   先反查原生真值（reconcilePaused 的同款手法）：真在播就刷新时间戳收队走人。
      try {
        const r = await NativeAudio.isPlaying({ assetId: this._assetId(this.trackIndex) })
        if (r && r.isPlaying) {
          this._lastTimeEventAt = Date.now()
          // 复审修正（后台耗电）：后台正常播放时事件不投递，每 12s 反查 + re-arm
          // 会整晚循环。最多反查 3 次：3 次都确认在播 = 后台播放无疑，停手。
          // 回前台有 sa:time / reconcile 恢复观察，不需要看门狗一直盯着。
          this._watchdogRechecks = (this._watchdogRechecks || 0) + 1
          if (this._watchdogRechecks < 3) this._armStartWatchdog()
          return
        }
      } catch (_) { /* 反查失败：走原自愈路径（宁可错杀也不能不出声） */ }
      this._watchdogFired = true
      console.warn('启动看门狗触发：play 后从未出声，清缓存重载')
      this.onState({ state: 'buffering', isPlaying: true, reason: 'start-watchdog' })
      try {
        try { await NativeAudio.clearCache?.() } catch (_) {}
        await this._nativeLoadTrack(this.trackIndex, this._fileTimeFor(this.trackIndex))
        await NativeAudio.play(this._playArgs(this._assetId(this.trackIndex), this._fileTimeFor(this.trackIndex)))
        this._playingAssetIdx = this.trackIndex
        this._startDeadline = Date.now() + 15000
        this._armStartWatchdog()   // 再观察一轮；仍不出声就真报错
      } catch (e) {
        console.warn('看门狗自愈失败', e)
        this._starting = false
        this.buffering = false
        this.playing = false
        this._wantPlaying = false
        this.onState({ state: 'error', isPlaying: false, reason: 'start-watchdog-failed' })
      }
    // 默认 12 秒：冷启动/弱网真慢给了足够余量，缓存卡死也不至于让用户干等。
    // 测试可通过 this._watchdogMs 注入更短的值（不必真等 12 秒）。
    }, this._watchdogMs ?? 12000)
  }

  async pause() {
    return this._enqueue(async () => {
      this._wantPlaying = false
      this._starting = false
      try {
        if (this.isNativeEngine) await NativeAudio.pause({ assetId: this._assetId(this.trackIndex) })
        else if (this._audio) this._audio.pause()
      } finally {
        // 原生 pause 抛错也必须发 paused 状态：否则 app.js 的 stopListening()
        // 不会执行，stats.js 的 cur 会一直活着跨夜写虚假时长。
        this.playing = false
        this.buffering = false
        this.onState({ state: 'paused', isPlaying: false })
        this._stopWebTicker()
        // ⚠️ 暂停后必须放弃音频焦点（Android）：插件握着焦点时，别的 App 用完
        // 释放焦点会回调 GAIN → 插件自动 resume = 幽灵出声（老板 2026-09-20 报）。
        // 放在 pause 之后（先真停再放焦点，避免中间空档别的 App 抢不到）。
        // 不 await 阻塞后续：失败也不影响暂停这件事。
        BookPlayer.releaseAudioFocus().catch(() => {})
        // 暂停 = 用户明确停下的位置，立刻回写 ABS。
        // 之前只靠 10s 节流 + complete/finish，"听完这集前的暂停"会把
        // 最后几秒漏在服务端外面，恢复时就贴着集尾（见 load 的结尾贴齐）。
        this._syncProgress(true)
      }
    })
  }

  /**
   * 恢复播放的兜底闸门（2026-09-27 家长加时轮）。
   * 所有「从暂停/停止恢复出声」的路径都该走这里，而不是裸 `play()`：
   * toggle()、锁屏/通知栏播放键（remotePlay + web mediaSession）。
   * 闸门由 app.js 注入（`_saGate`）；没注入时直接放行（行为与旧版一致）。
   * @returns {Promise<boolean>} false = 被家长管控拦下（闸门自己负责提示）
   */
  async gatedPlay() {
    if (this._saGate) {
      let ok = false
      try { ok = await this._saGate() } catch (_) { ok = true }   // 闸门自身出错不挡用户
      if (!ok) return false
    }
    return this.play()
  }

  async toggle() {
    // 装载闸门（老板 2026-09-20 报「历史记录点了等不到声音」的一部分）：
    // load() 还在进行时（preload 定位尚未完成）点播放/暂停，会和装载交叉 ——
    // play 抢在 preload 之前执行就会 reject，用户看到的就是「点了没反应」。
    // 装载中的点击直接忽略（最多几百 ms，比出错误反馈好）。
    if (this._loading) return
    // 家长管控兜底闸门（2026-09-27）：playItem() 只拦「新起播」，而恢复播放的
    // 入口（迷你条/播放页大播放键）都走这里。到点被自停后孩子点播放键必须被拦住
    // —— 否则家长的加时限制形同虚设。
    // 已在播（toggle = 想暂停）不受影响：只拦「从停到播」这一次。
    if (!this._wantPlaying && !this.playing) return this.gatedPlay()
    return this._wantPlaying ? this.pause() : this.play()
  }

  /** 跳到全书某个时间点 */
  /**
   * 跳转到 bookTime。
   * @param {number} bookTime 整本书的时间位置（秒）
   * @param {object} [opts]
   * @param {boolean} [opts.autoPlay=false] 跳完强制开播。
   *   选集走 true（老板 2026-09-13：「点选一集之后不自动播放」—— 之前语义是
   *   「跟随当前状态」，暂停态点选集就停在暂停，看起来像点了没反应）；
   *   进度条拖拽/±15s 保持默认 false（用户拖到某处不一定要立刻响）。
   */
  async seek(bookTime, opts = {}) {
    const t = Math.max(0, Math.min(bookTime, this.duration || 0))
    const idx = this._trackIndexForBookTime(t)
    const wasPlaying = this.playing || opts.autoPlay === true

    if (idx !== this.trackIndex || !this.isNativeEngine) {
      // 换轨（或浏览器版直接换 src）
      this.trackIndex = idx
      this.currentBookTime = t
      const fileTime = Math.max(0, t - (this.tracks[idx]?.startOffset || 0))
      if (this.isNativeEngine) {
        // 先载入，再由 play({time}) 一次定位（避免 setCurrentTime 与 play 竞态）
        await this._nativeLoadTrack(idx, fileTime)
      } else {
        await this._webLoadTrack(idx, fileTime)
      }
    } else if (this.isNativeEngine) {
      // 同一音轨内：setCurrentTime 是异步派发到音频队列的，
      // 若紧接着调用 play()（其 time 默认 0）会把它覆盖回开头。
      // 所以先等定位完成，再恢复播放。
      await NativeAudio.setCurrentTime({ assetId: this._assetId(idx), time: t - (this.tracks[idx]?.startOffset || 0) })
      this.currentBookTime = t
    } else if (this._audio) {
      this._audio.currentTime = t - (this.tracks[idx]?.startOffset || 0)
      this.currentBookTime = t
    }

    this.currentBookTime = t
    this._emitTime()
    if (wasPlaying) await this.play()
    else await this.pause()
    this._syncProgress(true)
  }

  /** 上一集 / 下一集（章节=音轨） */
  async nextTrack() {
    // 乱序模式：「下一首」= 随机另一首（否则按钮在乱序下会表现得很"顺序"，很怪）
    if (this.playMode === 'shuffle' && this.tracks.length > 1) {
      await this._gotoTrack(this._randomOtherIndex())
      return
    }
    if (this.trackIndex >= this.tracks.length - 1) return
    await this._gotoTrack(this.trackIndex + 1)
  }

  /** 乱序：随机取一个与当前不同的音轨下标（轨数 ≥2 时保证一定不同） */
  _randomOtherIndex() {
    const n = this.tracks.length
    if (n <= 1) return this.trackIndex
    let i = this.trackIndex
    // 最多试 12 次，避免极端运气下一直转到自己
    for (let k = 0; k < 12 && i === this.trackIndex; k++) i = Math.floor(Math.random() * n)
    if (i === this.trackIndex) i = (this.trackIndex + 1) % n
    return i
  }

  /** 设置播放模式：'order' | 'repeat' | 'shuffle' */
  setPlayMode(mode) {
    this.playMode = ['order', 'repeat', 'shuffle'].includes(mode) ? mode : 'order'
    return this.playMode
  }

  async prevTrack() {
    // 播放超过 3 秒则回到本集开头，否则上一集（跟主流播客 App 一致）
    const t = this.tracks[this.trackIndex]
    const fileTime = this.currentBookTime - (t?.startOffset || 0)
    if (fileTime > 3 || this.trackIndex === 0) return this.seek(t?.startOffset || 0)
    await this._gotoTrack(this.trackIndex - 1)
  }

  async _gotoTrack(i) {
    if (i < 0 || i >= this.tracks.length) return
    const wasPlaying = this.playing
    this.trackIndex = i
    const start = this.tracks[i].startOffset || 0
    this.currentBookTime = start
    // 载入时不预置位置（真正位置由下面的 play({time}) 决定），避免两次定位打架
    if (this.isNativeEngine) await this._nativeLoadTrack(i, 0)
    else await this._webLoadTrack(i, 0)
    this._emitTime()
    // 关键：一次到位 —— play() 里会带上正确的 time，避免"预置位置被 play 重置成 0"
    if (wasPlaying) await this.play()
    else if (this.isNativeEngine) {
      // 暂停态换集：也要把位置放对，否则之后点播放会从 0 开始
      try { await NativeAudio.setCurrentTime({ assetId: this._assetId(i), time: 0 }) } catch (_) {}
    }
    this._syncProgress(true)
    this.onTrackChange({ index: i, total: this.tracks.length, track: this.tracks[i] })
  }

  async setRate(rate) {
    this.rate = rate
    if (this.isNativeEngine) {
      // iOS: setRate 直接映射 AVPlayer.rate，支持 0.25~4.0
      // Android: 远程音频的 setRate 目前是空转（RemoteAudioAsset 未覆写），实机验证时确认
      try { await NativeAudio.setRate({ assetId: this._assetId(this.trackIndex), rate }) } catch (_) {}
    } else if (this._audio) {
      this._audio.playbackRate = rate
    }
  }

  /**
   * 实际生效的音量 = min(用户设定的音量, 家长上限)。
   * 所有真正下发到原生层/HTMLAudio 的地方都必须用它，不要直接用 _volume。
   */
  _effectiveVolume() {
    const cap = Number.isFinite(this._volumeCap) ? this._volumeCap : 1
    const v = Number.isFinite(this._volume) ? this._volume : 1
    return Math.max(0.01, Math.min(v, cap))
  }

  /**
   * 原生层已下发的音量值（跨 asset 复用；resetNativeVolumeState() 显式清空）。
   * 用途：play() 必须带 volume，但绝大多数情况（音量 100%、上限未设）
   * 插件的默认值就是正确值 —— 没必要为它多付一次桥调用。
   */
  _nativeVolumeApplied() {
    return this._lastVolumeSent
  }

  /**
   * 装轨/重新加载 native 播放器后调用：那条 asset 的音量回到插件默认（100%），
   * 我们记录的"已下发值"随之失效。
   */
  _resetNativeVolumeState() {
    this._lastVolumeSent = null
  }

  /** 把当前生效音量下发到当前音轨（仅在与上次下发值不同时才发桥调用） */
  async _applyNativeVolume(assetId = this._assetId(this.trackIndex), force = false) {
    const eff = this._effectiveVolume()
    if (!force && this._lastVolumeSent === eff) return
    try {
      await NativeAudio.setVolume({ assetId, volume: eff })
      this._lastVolumeSent = eff
    } catch (_) {}
  }

  /**
   * play() 参数：**必须显式带 volume**。
   * 插件 play 的 volume 默认值两端都是 1.0，且 Android 的 playInternal 会无条件
   * `player.setVolume(1.0)`（只有传 0 才跳过）、iOS 会 `player.volume = initialVolume`。
   * 不传 = 每次开播（暂停恢复、切集、换书、看门狗自愈）音量被打回 100%，
   * 连家长音量上限也一起被打穿。仅在音量真的不是 100% 时才带上，
   * 保持"音量 1 + 无上限"这条主路径的桥调用次数不变。
   */
  _playArgs(assetId, time) {
    const eff = this._effectiveVolume()
    const args = { assetId, time }
    // 浮点比较用容差：0.6 这类值乘除后可能有尾差
    if (Math.abs(eff - 1) > 1e-6) args.volume = eff
    return args
  }

  /** 音量增减（语音“大声点/小声点”用），0.1~1.0 */
  async setVolume(v, { enforceCap = true } = {}) {
    // 家长音量上限（老板 2026-09-13）：设置过 volumeCap 后，App 内任何音量调整
    // （语音"大声点"、UI）都不会超过上限。系统音量不归我们管。
    //
    // ⚠️ 只刷新上限值、**不把上限写进 _volume**（2026-09-14 修）：
    // 老写法 `v = Math.min(v, cap)` 会把"用户想要的音量"永久限制在上限内，
    // 家长之后取消/调高上限时音量也回不来（实测：设过 0.6 后取消上限仍是 0.6）。
    // 正确做法：_volume = 用户意图，_effectiveVolume() = min(意图, 上限)。
    if (enforceCap) {
      try {
        const { volumeCap } = await import('./parental.js')
        this._volumeCap = await volumeCap()
      } catch (_) {}
    }
    this._volume = Math.max(0.1, Math.min(1, Number(v) || 0))
    if (this.isNativeEngine) {
      // force=true：用户/语音显式调音量，即使算出的生效值碰巧和上次相同也下发一次
      await this._applyNativeVolume(this._assetId(this.trackIndex), true)
    } else if (this._audio) {
      this._audio.volume = this._effectiveVolume()
    }
  }

  /**
   * 家长改了音量上限后立即生效（不改变用户设定的音量，只重新套一次封顶）。
   */
  async reapplyVolumeCap() {
    try {
      const { volumeCap } = await import('./parental.js')
      this._volumeCap = await volumeCap()
    } catch (_) { return }
    const eff = this._effectiveVolume()
    if (this.isNativeEngine) {
      if (!this._loadedIdx.has(this.trackIndex) && this._playingAssetIdx == null) return
      await this._applyNativeVolume(this._assetId(this.trackIndex), true)
    } else if (this._audio) {
      this._audio.volume = eff
    }
  }

  async nudgeVolume(delta) {
    return this.setVolume((this._volume ?? 1) + delta)
  }

  async stop({ silent = false } = {}) {
    clearTimeout(this._startWatchdog)
    this._stopNativeTicker()
    this._wantPlaying = false
    this._starting = false
    this.buffering = false
    await fgStop()
    if (this.isNativeEngine) {
      // 只卸载「真正装载过」的 asset —— 不要遍历全部音轨！
      // 审计（2026-09-13，老板报「历史记录播放有时不行」）：
      //   《示例长篇》1546 轨，原来这里 for 全表逐个 await unload，
      //   实测 1548 次原生桥调用，真机 0.8~4.6 秒纯等待；这些 assetId 里
      //   除了当前装载的，其余根本没 preload 过（unload 会 reject，白跑一趟）。
      //   表现就是「偶发卡住/点了没反应」，且书越大越容易撞上。
      // 兜底：额外扫一遍 _loadedIdx（历史装载记录），最后再补一发当前轨附近，
      // 防止极早期版本留下的错位 id 残留（只多 2 次调用，与轨数无关）。
      const candidates = new Set([...this._loadedIdx])
      candidates.add(this.trackIndex)
      if (this._playingAssetIdx != null) candidates.add(this._playingAssetIdx)
      for (const i of candidates) {
        if (i == null || i < 0 || i >= this.tracks.length) continue
        await this._killAsset(i)
      }
      this._playingAssetIdx = null
    } else if (this._audio) {
      this._audio.pause()
      this._audio.removeAttribute('src')
      this._audio.load()
      this._audio = null
    }
    // 预热兜底清理（2026-10-11）：stop 是换书/停播的必经之路，
    // 这里扫一次预热 assetId，防任何路径漏掉 stopWarmup 后残留出声。
    // 幂等：没有预热时也只多两次桥调用。
    this._warmBookId = null
    this._warmTrackIdx = null
    this._warmUrl = null
    this._warmPos = null
    this._warmIdxPromise = null
    if (this.isNativeEngine) {
      const warmId = `${this.warmPrefix}0`
      try { await NativeAudio.stop({ assetId: warmId }) } catch (_) {}
      try { await NativeAudio.unload({ assetId: warmId }) } catch (_) {}
    }
    this.playing = false
    this._stopWebTicker()
    if (!silent) this.onState({ state: 'stopped', isPlaying: false })
  }

  /** 结束播放：关会话 + 保存进度 */
  async finish() {
    const { currentTime } = this.position()
    if (this.sessionId) {
      await this._api()?.closeSession(this.sessionId, currentTime, this._timeListened, this.duration)
      this.sessionId = null
    }
    this._timeListened = 0
    await this.stopWarmup()   // 听完整本收工：预热判据一并作废（下次启动会重新预热新书）
  }

  position() {
    return { currentTime: this.currentBookTime, duration: this.duration, trackIndex: this.trackIndex }
  }

  /**
   * 语音识别打断后恢复播放。
   * 语音插件在 iOS 上 setActive(false) 会把整个音频会话关掉，
   * 播放器内部状态可能还是"在播"、但系统层面已经静音 —— 必须重新激活会话。
   *
   * @param {boolean} force 语音开始前确实在播时传 true。
   *   因为系统打断会触发 playbackState 事件把 this.playing 置为 false，
   *   只看 this.playing 会误判成"本来就没播"从而不恢复。
   */
  async resumeAfterVoice(force = false) {
    if (!this.isNativeEngine) return
    if (!force && !this.playing) return
    try {
      // 顺序重要：先 configure 把类别抢回 .playback（蓝牙路由），
      // 再 resume —— 插件 resume() 内部会 activateSession()。
      await BookPlayer.reassertSession()
      await NativeAudio.resume({ assetId: this._assetId(this.trackIndex) })
      this.playing = true
      this.onState({ state: 'playing', isPlaying: true, reason: 'resumeAfterVoice' })
      this._startNativeTicker()
    } catch (_) {}
  }

  // ---------- 内部：原生实现 ----------
  _assetId(trackIdx) { return `${this.assetPrefix}${trackIdx}` }

  /** 当前音轨内的偏移（秒）：全书时间 - 该轨 startOffset */
  _fileTimeFor(idx) {
    const off = this.tracks[idx]?.startOffset || 0
    return Math.max(0, this.currentBookTime - off)
  }

  /**
   * 彻底停掉一条音轨（stop + unload）。
   *
   * ⚠️ 插件里**每个 assetId 就是一个独立的原生播放器实例**。
   * 切集时如果只 preload 新的、不停旧的，旧的那条会继续出声 ——
   * 表现为"选完新集，旧集还在响，两个声音叠在一起"。
   * 所以每次换轨前必须先 stop + unload 旧 assetId。
   */
  async _killAsset(idx) {
    if (idx == null || idx < 0) return
    const assetId = this._assetId(idx)
    try { await NativeAudio.stop({ assetId }) } catch (_) {}
    try { await NativeAudio.unload({ assetId }) } catch (_) {}
    this._loadedIdx.delete(idx)
    if (this._playingAssetIdx === idx) this._playingAssetIdx = null
  }

  /**
   * 只保留 wantIdx 这一条音轨，把其它已装载的全部杀掉。
   * 这是"两个声音同时响"的结构性保证：插件里每个 assetId 是独立播放器，
   * 只要保证同时只有一条存活，就不可能叠音。
   */
  async _keepOnly(wantIdx) {
    const others = [...this._loadedIdx].filter(i => i !== wantIdx)
    for (const i of others) await this._killAsset(i)
    if (this._playingAssetIdx != null && this._playingAssetIdx !== wantIdx) {
      await this._killAsset(this._playingAssetIdx)
    }
  }

  // ---------- 冷启动预热（老板 2026-10-11 拍板：只做预热，不做内网直连）----------
  /**
   * 为什么存在：第一次打开 → 点历史记录 → 出声，慢的一环是 ExoPlayer 冷启动
   * （TCP/TLS + 拉 moov 元数据 + 缓冲首块数据，公网 + 大元数据能到数秒）。
   * 预热 = app 启动后在后台对「继续听第一本」的续播集先 preload（只准备不出声），
   * 再 seek 到续播落点（position，0.16.1 起）—— ExoPlayer 把**落点区段**的数据
   * 写进磁盘缓存（SimpleCache 20MB LRU，按「URL+字节区间」键控）。
   * 用户真点播放时，正式 load 的 preload 走**同一个 URL**（app.js 保证两端用
   * hub.trackUrl 的同一拼法）且 seek 同一落点 → 磁盘缓存直接命中，几乎秒响。
   * 0.15.0 的教训：只 preload 不 seek，暖的是文件头那段，而续播从音轨中间开始
   * —— 区间不重叠全部 miss，等于白暖（真机 10 来秒转圈的根因，0.16.1 修）。
   *
   * 设计要点（回归测试 §21/§22 全覆盖）：
   * - assetId 用独立前缀 `pre-`：`_indexFromAssetId` 只认 `sa-` 前缀 → 预热轨的事件
   *   解析不出真实音轨。这类事件**必须当场丢弃**：currentTime 一直有过滤，
   *   complete/playbackState 到 0.17.1 才补上（此前写的是「认不出就放行」）。
   * - ⚠️ 0.17.1 真机 bug 的根因一句话：**落点快照的 fileTime 没钳到本集时长** ——
   *   集尾暂停/听完时写出 duration，下次冷启动把预热轨 seek 到音轨末尾 → ExoPlayer 进
   *   STATE_ENDED → 插件发 complete/playbackState（assetId='pre-0'）→ 被当成"本集播完"，
   *   正在播的音轨被杀掉重装（出声 2 秒 → 掐断 → 转圈十几秒 → 停在暂停态要再点一次）。
   *   两头一起修：落点钳上限（_syncProgress）+ 非本播放器 assetId 一律不理（事件过滤）。
   * - 不做「搬移到正式位」的花活：正式 load 里 stop() 会清掉 pre-0 asset，
   *   但磁盘缓存不随 unload 消失 —— 同 URL 的常规 preload 自动命中，效果等价、
   *   路径唯一、无竞态。
   * - 不走 _loadChain：预热绝不阻塞正式装载，失败静默（纯增益）。
   * - 失效安全：换书/切源 stopWarmup 主动作废；stop()/finish() 兜底清理。
   */

  /** 后台预热一本书的续播集。任何失败都静默（预热只是优化，绝不能引入新故障）。
   *  trackIndex 由调用方（app.js）按章节表算好——预热时 player.tracks 还是空的，
   *  player 自己算不了落点。串行化：多次 warmup 排队，后到的赢。
   */
  warmup({ itemId, url, headers = null, trackIndex = 0, position = 0 }) {
    if (!this.isNativeEngine) return Promise.resolve()   // web 引擎无原生缓存可暖
    if (!itemId || !url) return Promise.resolve()
    const run = Promise.resolve(this._warmIdxPromise).catch(() => {})
      .then(() => this._warmupInner({ itemId, url, headers, trackIndex, position }))
      .catch(() => {})                                   // 预热失败绝不外抛
    this._warmIdxPromise = run
    return run
  }

  async _warmupInner({ itemId, url, headers, trackIndex, position = 0 }) {
    // 正式会话进行中/装载中 → 不抢（预热只是锦上添花）
    if (this.playing || this._wantPlaying || this._loading) return
    // 已有同书同址同落点的预热在位 → 不重复
    if (this._warmBookId === itemId && this._warmTrackIdx === trackIndex && this._warmUrl === url && this._warmPos === position) return
    await this.stopWarmup()                     // 作废上一本书/上一版 URL 的预热
    try { await this.init() } catch (_) {}      // 必须等 init 收尾（deinitPlugin 竞态，见 init 注释）
    // init 间隙用户点播了 → 收手（重新查，init 是第一个 await，状态可能已变）
    if (this.playing || this._wantPlaying || this._loading) return
    await this._warmPreload(url, headers)
    // ⚠️ preload 完成后必须复查：预热期间用户可能已点播放（_loadBody 同步判死了
    // 预热判据），此时不能再把判据登记回去 —— 否则下一次 warmup 的防重复检查
    // 会被污染，且「可用预热」与原生层现实不符。
    if (this._warmBookId != null) return
    if (this.playing || this._wantPlaying || this._loading) return
    this._warmBookId = itemId
    this._warmTrackIdx = trackIndex
    this._warmUrl = url
    this._warmPos = position
    // 0.16.1 关键修复：preload 只从文件头第 0 字节开始缓冲（插件 prepare() 不带位置），
    // 而续播落点在音轨中间 —— 简单缓存按「URL+字节区间」命中，头部那段对中间起播
    // 全部 miss，等于白暖（老板 2026-10-31 报「起播还是转圈 10 来秒」的根因）。
    // 追加一次 seek：暂停态的 seekTo 会把 ExoPlayer 的缓冲挪到正式播放要读的那段，
    // 正式 play(fileTime) 同区间 → 磁盘缓存命中，接近秒开。
    if (position > 0) await this._warmSeek(position)
  }

  /** 预热落点 seek：对 pre-0 下发 setCurrentTime（暂停态 seek，不出声不占焦点）。失败静默。 */
  async _warmSeek(position) {
    try { await NativeAudio.setCurrentTime({ assetId: `${this.warmPrefix}0`, time: position }) } catch (_) {}
  }

  /** 预热专用 preload：固定 assetId 'pre-0'，只准备不出声，不带通知元数据。 */
  async _warmPreload(url, headers) {
    const assetId = `${this.warmPrefix}0`
    // ERROR_AUDIO_EXISTS 兜底：残留的预热 asset 先卸再装（同 _nativeLoadTrack 的手法）
    try { await NativeAudio.preload({ assetId, assetPath: url, isUrl: true, headers: headers || undefined }) }
    catch (_) {
      try { await NativeAudio.unload({ assetId }) } catch (_) {}
      try { await NativeAudio.stop({ assetId }) } catch (_) {}
      await NativeAudio.preload({ assetId, assetPath: url, isUrl: true, headers: headers || undefined })
    }
  }

  /** 作废当前预热：换书/切源/听完整本收工时调用。幂等、静默。 */
  async stopWarmup() {
    if (this._warmTrackIdx == null && this._warmBookId == null) return
    this._warmBookId = null
    this._warmTrackIdx = null
    this._warmUrl = null
    this._warmPos = null
    this._warmIdxPromise = null
    if (!this.isNativeEngine) return
    try { await NativeAudio.stop({ assetId: `${this.warmPrefix}0` }) } catch (_) {}
    try { await NativeAudio.unload({ assetId: `${this.warmPrefix}0` }) } catch (_) {}
  }

  async _nativeLoadTrack(idx, fileTime) {
    const t = this.tracks[idx]
    if (!t) return
    const url = t.url         // 已在 api 层拼好 token
    const assetId = this._assetId(idx)

    // 关键：先保证原生层只剩目标这一条，否则旧音轨会继续出声（叠音）
    await this._keepOnly(idx)
    // 同一条音轨重新载入（seek/重播）也要先彻底停，避免重影
    await this._killAsset(idx)
    // （预热命中不在这里体现：冷启动预热已把同 URL 数据写进 ExoPlayer 磁盘缓存，
    //  下面的常规 preload 自动命中，无需搬移 —— 见 warmup 注释的设计要点。）

    // 有本地缓存就用本地文件：不耗流量、无网也能听。
    // 优先走懒解析器（每次一次桥调用），没有才回落整本映射。
    let local = this.localMap?.[idx]
    if (!local && this._localResolver) {
      try { local = await this._localResolver(idx) } catch (_) { local = null }
      if (local) this.localMap[idx] = local
    }
    const useLocal = !!local
    const preloadArgs = {
      assetId,
      assetPath: useLocal ? local : url,
      isUrl: true,
      // 本地文件不要带鉴权头（file:// 传 header 在个别实现上会失败）
      headers: useLocal ? undefined : (t.headers || undefined),
      notificationMetadata: this.notification ? {
        title: this.notification.title,
        artist: this.notification.artist,
        album: this.notification.album,
        artworkUrl: this.notification.artworkUrl,
      } : undefined,
    }
    try {
      await NativeAudio.preload(preloadArgs)
    } catch (firstErr) {
      // 插件对"assetId 已存在"的 preload 直接 reject（ERROR_AUDIO_EXISTS）。
      // 什么时候会发生：App 被系统杀掉时，原生层的 asset 没来得及 unload（前台服务
      // 把进程保活），重开 App 后同一下标的 assetId 与残留的撞车 ——
      // 表现就是「继续听第一本（被杀时正播的那本）永远加载不出来」：
      // preload reject → load() 抛 → playItem 中断 → play() 没执行，
      // 但 UI 已进播放页显示"正在播放"。
      // 修法：先彻底卸载这条 assetId，再重试一次；再失败才真报错。
      try { await NativeAudio.unload({ assetId }) } catch (_) {}
      try { await NativeAudio.stop({ assetId }) } catch (_) {}
      try {
        await NativeAudio.preload(preloadArgs)
      } catch (secondErr) {
        console.warn('preload 两次失败', assetId, firstErr?.message, secondErr?.message)
        throw secondErr
      }
    }
    this._loadedIdx.add(idx)
    if (fileTime > 0.5) {
      try { await NativeAudio.setCurrentTime({ assetId, time: fileTime }) } catch (_) {}
    }
    // ⚠️ 插件的音量是 per-asset 的：新 preload 的 asset 音量是默认 100%，
    // 不在这里重新套上限/当前音量，每次切集/换书音量都会弹回 100%
    // —— 这正是「音量上限不生效」的另一半根因（2026-09-14）。
    // 2026-09-17：这里重套的是 **下一条 play() 之前** 的音量；play() 本身也
    // 必须带 volume（见 _playArgs），否则 play 内部的默认值 1.0 会立刻覆盖它。
    this._resetNativeVolumeState()
    if (Math.abs(this._effectiveVolume() - 1) > 1e-6) {
      await this._applyNativeVolume(assetId)
    }
  }

  _onNativeTime(ev) {
    // ev: { assetId, currentTime, duration }
    const idx = this._indexFromAssetId(ev.assetId)
    if (idx === null || idx !== this.trackIndex) return
    // 🚨 幽灵播放护栏（老板 2026-09-20「暂停后别的 App 一放，悦耳自己出声」）：
    // 收到 currentTime 事件 = 原生层**确实在推进播放**。若用户意图是暂停
    // （_wantPlaying=false），说明原生层被插件自动恢复了（焦点 GAIN / 后台回前台），
    // 而 UI 还停在暂停态 —— 立刻压回去，不必等用户手动「播放再暂停」。
    if (!this._wantPlaying) {
      this._forcePauseGhost(ev.assetId)
      return
    }
    this._lastTimeEventAt = Date.now()   // 供启动看门狗判断"真的出过声"
    // 首条 currentTime = ExoPlayer 真的开始出声了（play() 置的起播缓冲到此结束）
    if (this.buffering) {
      // 起播耗时结算：play() → 首条 currentTime（0.16.1 量化埋点，关于页展示）
      if (this._startT0 != null) this.lastStartLatencyMs = Date.now() - this._startT0
      this._startT0 = null
      this.buffering = false
      this.onState({ state: 'playing', isPlaying: true, reason: 'first-time-event' })
    }
    const off = this.tracks[idx]?.startOffset || 0
    this.currentBookTime = off + (ev.currentTime || 0)
    this._timeListened += 1     // currentTime 事件约 1s 一次，近似累计
    this._emitTime()
    this._syncProgress()
  }

  /** 把"原生在播、用户意图是暂停"的幽灵播放压停（下发原生 pause + 放焦点 + 状态归零） */
  _forcePauseGhost(assetId) {
    const id = assetId || this._assetId(this.trackIndex)
    try { NativeAudio.pause({ assetId: id }) } catch (_) {}
    BookPlayer.releaseAudioFocus().catch(() => {})
    this._starting = false
    this._startT0 = null
    this.buffering = false
    this.playing = false
    this.onState({ state: 'paused', isPlaying: false, reason: 'ghost-guard' })
    try { this.onGhostPause?.() } catch (_) {}
  }

  /**
   * 状态对账（回到前台/可见性变化时调用）：
   * JS 侧认为"已暂停"，但原生层可能被插件自动恢复还在播（且没广播事件）——
   * 直接问一次原生层真值，真在播就压停。解决「播放控制器管不住它、
   * 必须手动播放再暂停」的现象，不必等用户操作。
   */
  async reconcilePaused() {
    if (!this.isNativeEngine) return
    if (this._wantPlaying || this.playing || this._loading) return
    if (!this.tracks?.length) return
    const assetId = this._assetId(this.trackIndex)
    try {
      const r = await NativeAudio.isPlaying({ assetId })
      if (r?.isPlaying) this._forcePauseGhost(assetId)
    } catch (_) {}
  }

  _onNativeState(ev) {
    // ⚠️ 0.17.1：非本播放器音轨的状态事件一律不予理会。预热轨（`pre-0`）在
    //   stopWarmup()/stop()/unload 时会被插件发一条 playbackState{assetId:'pre-0', state:'stopped'}，
    //   而这里**原本完全没有 assetId 过滤** —— _wantPlaying=true 时它径直走进
    //   _resolveRealPause 反查路径，把正在播的会话搅成转圈/暂停（真机「起播被劫持」的第二条腿）。
    //   ⚠️ 只挡「assetId 存在且解析不出真实音轨」：远程控制事件（remotePlay/remotePause）
    //   常常**不带 assetId**，那条路必须照旧处理，否则锁屏按键失灵（回归测试 §22）。
    if (ev && ev.assetId && this._indexFromAssetId(ev.assetId) === null) return
    // 远程控制（锁屏/通知栏）也会触发这里，UI 必须跟着变
    const playing = ev?.state === 'playing'

    // 🚨 焦点自动恢复护栏（老板 2026-09-20 报「悦耳暂停后，用别的 App 播放音频，
    //    悦耳自己又响起来、播放控制器管不住它」）：
    // 插件会在两类时机**自己恢复播放**、只广播一条 playing 事件（甚至不广播）：
    //   - 音频焦点回到自己（AUDIOFOCUS_GAIN，别的 App 停止/释放焦点）：
    //     onAudioFocusChange 自动 resume 全部音轨（NativeAudio.java:149）
    //   - App 从后台回前台且 backgroundPlayback 配置缺失时：handleOnResume 自动 resume
    // 这些自动恢复完全不知道「用户是不是主动暂停过」。若这不是用户意图
    // （_wantPlaying=false）→ 立刻压回去：下发原生 pause + UI 维持暂停态。
    // ⚠️ 顺序铁律：remotePlay（用户在锁屏/通知栏按了播放）必须**先**处理 ——
    //   它到达时 JS 还没来得及设 _wantPlaying，先落护栏会被误杀（点了不出声）。
    //   它是明确的用户意图，意图标志照旧跟上；家长闸门（2026-09-27）用注入的
    //   _saGate 单独复核：被拦就压停 + 弹加时，到点后锁屏按播放也绕不过去。
    //   不复用 gatedPlay() 是有意的 —— 那会重复下发 play() 把播放位置重置。
    if (playing && ev?.reason === 'remotePlay') {
      // 锁屏播放键 = 用户明确要听：照常把意图标志跟上（原生层已经在播了，
      // 不再重复下发 play —— 那会把播放位置重置）。
      // 家长闸门在闸门注入时补查：被拦（到点自停后锁屏按播放也要家长解锁）
      // 就立刻压停 + 弹加时面板；没注入 _saGate（旧测试/无管控）则零行为变化。
      this._wantPlaying = true
      if (this._saGate) {
        this._saGate().then(ok => {
          if (!ok) {
            this._wantPlaying = false
            this._forcePauseGhost(ev.assetId || this._assetId(this.trackIndex))
          }
        }).catch(() => {})
      }
    } else if (playing && !this._wantPlaying
               && (ev?.reason === 'audioFocusGain' || ev?.reason === 'appResume')) {
      const assetId = (ev.assetId && this._indexFromAssetId(ev.assetId) !== null)
        ? ev.assetId
        : this._assetId(this.trackIndex)
      try { NativeAudio.pause({ assetId }) } catch (_) {}
      this._starting = false
      this.buffering = false
      this.playing = false
      this.onState({ state: 'paused', isPlaying: false, reason: 'focus-guard' })
      return
    }

    if (typeof ev?.currentTime === 'number') {
      const idx = this._indexFromAssetId(ev.assetId)
      if (idx !== null) {
        this.currentBookTime = (this.tracks[idx]?.startOffset || 0) + ev.currentTime
        this._emitTime()
      }
    }

    // ⚠️ "未在播"事件不能盲信：ExoPlayer 缓冲中、音频焦点被短暂抢占时
    // asset.isPlaying() 会闪回 false，插件据此发 paused/stopped ——
    // 但声音实际还在播。历史上这一下把 UI 从暂停键翻回播放键
    // （老板实测："正在播放时中间还是播放键"）。
    // 但也不能盲拒（之前 15s 容忍窗口的教训）：用户按锁屏暂停/拔耳机时
    // 原生层是真停了，UI 必须跟着翻回播放键，否则就是"假播放"。
    // 正确姿势：收到"未在播"→ 立即反查原生层真实状态（asset.isPlaying()），
    // 真停才翻，抖动维持原状。
    if (!playing && this._wantPlaying) {
      this._resolveRealPause(ev)
      return
    }

    this._starting = false
    // 原生确认"在播"（play() 后的确认事件 / 看门狗自愈后的重播）→ 起播缓冲结束。
    // 注意：这里 playing 分支只在事件明确说 playing 时进 —— paused/stopped 走下面
    // 的 _resolveRealPause 反查，不会误清。
    if (playing && this.buffering) this.buffering = false
    this.playing = playing
    this.onState({ state: ev?.state || (playing ? 'playing' : 'paused'), isPlaying: playing, reason: ev?.reason })
  }

  /**
   * 收到"未在播"事件后，向原生层核实到底停没停。
   * 核实期间 UI 保持当前状态（不闪），结果回来后一次性校准：
   *   真的停了 → 按暂停处理（用户意图标记一并清掉）
   *   还在播   → 维持播放态，视为缓冲/焦点抖动，UI 不动
   */
  _resolveRealPause(ev) {
    if (this._verifyingPause) return
    this._verifyingPause = true
    // 缓冲观感：短暂转圈比错误地显示"播放键"好 —— 用户知道在干活
    if (!this.buffering && this.playing) {
      this.buffering = true
      this.onState({ state: 'buffering', isPlaying: true, reason: ev?.reason })
    }
    const finish = (reallyPaused) => {
      this._verifyingPause = false
      if (reallyPaused) {
        // 原生层真停了：接受现实（锁屏暂停/拔耳机/系统抢占且未恢复）
        this._starting = false
        this.buffering = false
        this.playing = false
        // 锁屏/通知栏的暂停（remotePause）= 用户明确喊停：必须把意图标志一并清掉。
        // 不清的话（旧 bug）_wantPlaying 残留 true，之后别的 App 用完音频焦点
        // 插件自动 resume（audioFocusGain）时，焦点护栏会因「意图=播放」放行 →
        // 老板报的「暂停后用别的软件，悦耳自己又响起来」。
        // ⚠️ 2026-10-10 审计发现死键 bug：真停原因不止 remotePause 一种 ——
        //   永久焦点丢失（audioFocusLoss / 电话）、拔耳机（becomingNoisy）等
        //   系统确认的真停同样停在 _wantPlaying=true + playing=false 的撕裂态，
        //   之后 toggle() 会走 pause() 分支 → 播放键第一下没反应（要按两下）。
        //   audioFocusGain 护栏（:984）只挡「意图=暂停却自动恢复」，挡不住这种
        //   「意图=播放但已真停」的撕裂。所以：凡核实为真停，统一清意图标志 ——
        //   瞬态抢占（transient）不清：焦点回来由插件自动续上，那是 Android 惯例。
        const transient = /transient/i.test(String(ev?.reason || ''))
        if (!transient) this._wantPlaying = false
        this.onState({ state: 'paused', isPlaying: false, reason: ev?.reason || 'native-confirmed-pause' })
      } else {
        // 还在播：抖动，维持播放态
        this.buffering = false
        this.playing = true
        this.onState({ state: 'playing', isPlaying: true, reason: 'native-confirmed-playing' })
      }
    }
    let settled = false
    const settle = v => { if (!settled) { settled = true; finish(v) } }
    // 反查原生真值（若反查失败，短超时后按"还在播"兜底 —— 与用户意图一致，
    // 也避免把真在播的会话错杀成暂停）
    try {
      NativeAudio.isPlaying({ assetId: this._assetId(this.trackIndex) })
        .then(r => settle(!!(r && r.isPlaying === false)))
        .catch(() => setTimeout(() => settle(false), 400))
    } catch (_) {
      setTimeout(() => settle(false), 400)
    }
    // 硬超时：防止原生桥卡死让 UI 永远停在转圈
    setTimeout(() => settle(false), 2500)
  }

  /** 返回 Promise，便于调用方（含测试）等待换集真正完成 */
  async _onTrackEnd(ev) {
    // ⚠️ 必须校验 assetId：换集时被停掉的旧音轨可能延迟抛出 complete，
    // 不校验就会把刚选的新集又推进一集（表现为"选集后自己跳走"）。
    // ⚠️ 0.17.1 真机 bug（起播 2 秒出声后被掐断、转圈十几秒、停在暂停态）：
    //   **解析不出下标（idx===null）同样必须挡**。预热轨的 assetId 是 `pre-0`，
    //   `_indexFromAssetId` 只认 `sa-` → 返回 null；旧写法 `idx !== null && idx !== trackIndex`
    //   等于「认不出就放行」，于是预热轨 seek 到音轨末尾触发的 STATE_ENDED → complete
    //   被当成"本集播完" → _gotoTrack(下一集) 把正在播的音轨杀掉重装。
    //   凡不是本播放器真实音轨的 complete，一律不予理会（回归测试 §22）。
    if (ev && ev.assetId) {
      const idx = this._indexFromAssetId(ev.assetId)
      if (idx === null) return                     // 非本播放器音轨（预热 pre- 等）→ 忽略
      if (idx !== this.trackIndex) return          // 本播放器的别的轨（旧集迟到事件）→ 忽略
    }
    // 睡眠定时·按章节（老板 2026-09-16）：本集播完算消耗一次，
    // 听满 N 集/首 → 停在这里，**不**推进下一集。
    //
    // ⚠️ 必须在**单曲循环/乱序分支之前**：放在后面时「单曲循环 + 按章节定时」
    // 会永远不计数（repeat 分支先 return 了），定时形同不存在（审计发现）。
    // 语义：每"听完一遍"算一次，无论接下来是循环本曲、随机跳还是顺序接下一集。
    // 带 itemId：sleep 模块靠它判定「换书/换源」并作废计数（P1 §3.1）。
    if (this.onBeforeAdvance && this.onBeforeAdvance(this.itemId)) {
      // 本集已经自然播完，这里只需把状态收干净：不推进下一集、不让 UI 继续显示"播放中"。
      // 走 pause() 而不是只手改标志位 —— 它会真正下发原生 pause 并立刻回写进度，
      // 保证"停"是真的停（原生层不会再出声、服务器进度落在本集末尾）。
      // 注：sleep 模块的 firePause() 也会 pause 一次（它那条不 await）—— pause 幂等，
      // 这里再 await 一次是为了确定性（不指望另一条路径的时序）。
      const cur = this.tracks[this.trackIndex]
      this.currentBookTime = (cur?.startOffset || 0) + (cur?.duration || 0)
      try {
        await this.pause()
      } catch (_) {
        // 原生 pause 失败也要把内部状态收干净，否则 UI 停在"播放中"却没声音
        this.playing = false
        this.buffering = false
        this._wantPlaying = false
        this._starting = false
        this.onState({ state: 'paused', isPlaying: false, reason: 'sleep-stop' })
      }
      return
    }
    // 单曲循环（老板 2026-09-14）：本轨播完从头再来这一轨。
    // 注意 seek 用本轨起点（startOffset），autoPlay=true 保证循环不断声。
    if (this.playMode === 'repeat') {
      await this.seek(this.tracks[this.trackIndex]?.startOffset || 0, { autoPlay: true })
      return
    }
    // 乱序播放：自动接续时随机跳一首（手动 nextTrack 同逻辑）。
    // _gotoTrack 内部已按"当前是否在播"决定要不要接着播，这里不要再 play 一次。
    if (this.playMode === 'shuffle' && this.tracks.length > 1) {
      await this._gotoTrack(this._randomOtherIndex())
      return
    }
    // 单条音轨播完 → 自动下一集；最后一集 → 结束
    if (this.trackIndex < this.tracks.length - 1) {
      // 必须 await：否则换集过程中的异常会变成静默的未处理拒绝
      await this._gotoTrack(this.trackIndex + 1)
    } else {
      if (this._endedFired) return
      this._endedFired = true
      this.playing = false
      this.currentBookTime = this.duration
      this._emitTime()
      this.onEnd()
      // 整本听完 → 睡眠定时的剩余计数静默清零（不加这句，残留计数会带到下一本书：
      // 新书刚听 1 集就被莫名暂停 —— 第 4 轮审计发现）
      try { this.onBookEnd && this.onBookEnd() } catch (_) {}
      this.finish()
    }
  }

  _indexFromAssetId(assetId) {
    if (!assetId || !assetId.startsWith(this.assetPrefix)) return null
    const n = parseInt(assetId.slice(this.assetPrefix.length), 10)
    return Number.isFinite(n) ? n : null
  }

  // ---------- 内部：浏览器回退 ----------
  async _webLoadTrack(idx, fileTime) {
    const t = this.tracks[idx]
    if (!t) return
    if (!this._audio) {
      this._audio = new Audio()
      this._audio.preload = 'auto'
      this._audio.addEventListener('ended', () => this._onTrackEnd())
      this._audio.addEventListener('timeupdate', () => {
        const off = this.tracks[this.trackIndex]?.startOffset || 0
        this.currentBookTime = off + (this._audio.currentTime || 0)
        this._emitTime()
      })
      this._audio.addEventListener('play', () => {
        this.playing = true
        // web 引擎版"首条 currentTime"：真出声了，起播缓冲（play() 置位）到此结束
        if (this.buffering) this.buffering = false
        this.onState({ state: 'playing', isPlaying: true })
      })
      this._audio.addEventListener('pause', () => { this.playing = false; this.onState({ state: 'paused', isPlaying: false }) })
    }
    this._audio.src = t.url
    this._audio.playbackRate = this.rate
    // 家长音量上限：web 回退引擎同样每次装轨都套（见 _nativeLoadTrack 同款修复）
    this._audio.volume = this._effectiveVolume()
    this._setupMediaSession()
    await new Promise(res => {
      const done = () => res()
      this._audio.addEventListener('loadedmetadata', done, { once: true })
      setTimeout(done, 1500)
    })
    if (fileTime > 0.5) { try { this._audio.currentTime = fileTime } catch (_) {} }
  }

  _setupMediaSession() {
    if (!('mediaSession' in navigator)) return
    const n = this.notification
    if (!n) return
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: n.title || '', artist: n.artist || '', album: n.album || '',
        artwork: n.artworkUrl ? [{ src: n.artworkUrl, sizes: '400x400' }] : [],
      })
      navigator.mediaSession.setActionHandler('play', () => this.gatedPlay())
      navigator.mediaSession.setActionHandler('pause', () => this.pause())
      navigator.mediaSession.setActionHandler('previoustrack', () => this.prevTrack())
      navigator.mediaSession.setActionHandler('nexttrack', () => this.nextTrack())
    } catch (_) {}
  }

  _startWebTickerIfNeeded() { /* 浏览器版靠 timeupdate，无需 ticker */ }
  _stopWebTicker() { /* 同上 */ }

  /**
   * 原生兜底心跳（每 3 秒）
   * 为什么需要：进度回写本来只依赖插件的 currentTime 事件，
   * 但该事件在各种情况下可能不发（事件未注册成功、切后台被挂起、
   * 播放结束瞬间等），导致 ABS 的「继续听 / 历史记录」长期不更新。
   * 这里主动向原生层查一次当前播放位置，作为可靠来源。
   */
  _startNativeTicker() {
    if (!this.isNativeEngine || this._nativeTicker) return
    this._nativeTicker = setInterval(async () => {
      if (!this.playing || !this.sessionId) return
      try {
        const r = await NativeAudio.getCurrentTime({ assetId: this._assetId(this.trackIndex) })
        const t = r?.currentTime
        if (typeof t === 'number' && isFinite(t) && t >= 0) {
          const off = this.tracks[this.trackIndex]?.startOffset || 0
          // 只在原生层给的位置更靠前时纠正，避免把 seek 后的值往回拉
          if (this.currentBookTime < off + t) {
            this.currentBookTime = off + t
            this._emitTime()
          }
          this._timeListened += 3
        }
      } catch (_) {}
      this._syncProgress()
    }, 3000)
  }

  _stopNativeTicker() {
    if (this._nativeTicker) { clearInterval(this._nativeTicker); this._nativeTicker = null }
  }

  // ---------- 内部：通用 ----------
  _trackIndexForBookTime(bookTime) {
    if (!this.tracks.length) return 0
    for (let i = this.tracks.length - 1; i >= 0; i--) {
      if (bookTime >= (this.tracks[i].startOffset || 0) - 0.001) return i
    }
    return 0
  }

  _emitTime() {
    this.onTime({ currentTime: this.currentBookTime, duration: this.duration, trackIndex: this.trackIndex })
  }

  /** 每 ~10 秒把进度回写 ABS；force=true 用于暂停/跳转/章节切换 */
  _syncProgress(force = false) {
    if (!this.sessionId) return
    const now = Date.now()
    if (!force && now - this._lastSyncAt < 10000) return
    this._lastSyncAt = now
    const api = this._api()
    if (!api) return
    const listened = this._timeListened
    this._timeListened = 0
    // 故意不 await（_syncProgress 在播放循环上，不能被一次慢请求卡住），但显式
    // 挂 .catch 标记「失败也无所谓，下一轮 10s 后会重写」（§5.7，2026-10-12）：
    // 之前裸调用，若 syncSession 同步抛错就是 unhandled rejection。
    try { Promise.resolve(api.syncSession(this.sessionId, this.currentBookTime, listened, this.duration)).catch(() => {}) }
    catch (_) {}
    // 本地落点记忆（0.17.0 快速起播任务1）：每次进度同步时重写「最近在听」快照，
    // 保证下次冷启动 warmupFromLocal 用的是最新落点（不依赖 playItem 只写一次）。
    // fileTime = 本集内偏移 = currentBookTime - startOffset（与 _trackIndexForBookTime 同口径）。
    // 覆盖 playItem 里的那次写入（那里拿不到 startOffset 只能推算，且只在真正 play
    // 成功后写 —— 暂停/跳转/切集后的落点变化它覆盖不到）。故意不 await、失败静默：
    // 这只是预热素材，丢了无非回到 warmupFirstContinue 老路径。
    // ⚠️ fileTime 必须钳到 [0, 本集时长]（0.17.1 真机 bug 的源头）：在集尾暂停/听完时
    //   currentBookTime 正好 = startOffset + duration，不钳上限就写出「落点在音轨之外」，
    //   下次冷启动拿它 seek 预热轨 → ExoPlayer seek 到末尾直接 STATE_ENDED → 插件发
    //   complete/playbackState（assetId='pre-0'）→ 起播被劫持。口径与 playItem 那份写入一致。
    try {
      const t = this.tracks?.[this.trackIndex]
      const ino = String(t?.contentUrl?.match(/(?:file\/|\bid=)([^&/?]+)/)?.[1] ?? '').trim()
      if (ino) {
        const rec = {
          source: String(this.itemId || '').startsWith('nd:') ? 'nd' : 'abs',
          itemId: this.itemId || '',
          ino,
          trackIndex: this.trackIndex || 0,
          fileTime: Math.min(Math.max(0, this.currentBookTime - (t?.startOffset || 0)),
                             Number(t?.duration) || Infinity),
          ts: Date.now(),
        }
        import('./store.js').then(m => m.store.setJSON(m.CONFIG_KEYS.lastListenWarm, rec)).catch(() => {})
      }
    } catch (_) {}
    // Wi-Fi 自动缓存（0.17.0 任务3）：进度同步（≈每 10s 一次）后顺手触发一轮，
    // 决策/节流在 autocache 里（decideAutoCache 纯函数 + 5 分钟节流 + 串行队列），
    // 播放中会被 active 判据挡掉，真正下载只发生在暂停/换集间隙。动态 import
    // 是为了不把 app.js 拉进 player 的依赖图（player 在 app 之前加载）。
    // 故意不 await、不 catch 未处理（autoCacheTick 内部已全静默）。
    try { import('./autocache.js').then(m => m.autoCacheTick()).catch(() => {}) } catch (_) {}
  }

  _api() { return window.__abs || null }
}
