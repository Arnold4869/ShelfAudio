/**
 * ABS 3.x 登录 / 续期回归（0.18.0）
 *
 * 背景（2026-12-25 老板报「悦耳登录 ABS 报错」）：
 *   ABS 3.0 从 `POST /login` 移除了 legacy `user.token`，只给 `user.accessToken`
 *   （access 1 小时过期）+ `user.refreshToken`（仅当请求头带 `x-return-tokens: true`）。
 *   悦耳旧代码只读 `data.user.token` → 抛「登录响应里没有 token」，登录必失败。
 *
 * 本测试直接驱动真代码（api.js + servers.js），用假网络层分别扮演 2.x / 3.x 服务端，断言：
 *   1. 3.x 登录：读 accessToken 成功、拿到 refreshToken、请求确实带了 x-return-tokens 头
 *   2. 2.x 登录：仍读 user.token，refreshToken 为空串（向后兼容不回归）
 *   3. 3.x 撞 401：自动 /auth/refresh 续期后用新 token 重试，业务调用最终成功
 *   4. 续期**轮换**：旧 refreshToken 作废，新值被采用（用旧值再续期必须失败）
 *   5. 并发去重：多个请求同时撞 401 只发一次 /auth/refresh
 *   6. 续期失败（refresh token 也过期）：抛「登录已失效，请重新登录」，不无限重试
 *   7. 不递归：/auth/refresh 自己 401 时不再触发续期
 *   8. servers.js 落盘：登录后 refreshToken 进 store，续期轮换后回写，登出清空
 *
 * 每条断言都对应一个真实会挂的失败模式 —— 不是复刻逻辑自证。
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---------- 假网络层：可切换 2.x / 3.x 行为，并记录每个请求 ----------
const CALLS = []          // { path, method, headers }
const STATE = {
  mode: '3.x',            // '3.x' | '2.x'
  // 3.x 服务端的 token 表（模拟轮换：旧 refresh token 立即作废）
  accessToken: 'at-1',
  refreshToken: 'rt-1',
  // 401 模拟：前 N 次业务请求强制 401（模拟 access token 已过期）
  force401Times: 0,
  refreshFails: false,
  refreshCalls: 0,
  loginStatus: 200,
}
function resetState() {
  CALLS.length = 0
  STATE.mode = '3.x'
  STATE.accessToken = 'at-1'
  STATE.refreshToken = 'rt-1'
  STATE.force401Times = 0
  STATE.refreshFails = false
  STATE.refreshCalls = 0
  STATE.loginStatus = 200
}

function fakeFetch(url, opts = {}) {
  const u = String(url)
  const parsed = new URL(u, 'http://x')
  const pathOnly = parsed.pathname
  const headers = opts.headers || {}
  CALLS.push({ path: pathOnly, method: opts.method || 'GET', headers })
  const json = (o, status = 200) => ({ status, ok: status < 300, headers: {}, data: o })

  if (pathOnly === '/status') return json({ version: STATE.mode === '3.x' ? '3.0.1' : '2.36.0' })

  if (pathOnly === '/login') {
    if (STATE.loginStatus !== 200) return json({ error: 'Unauthorized' }, STATE.loginStatus)
    if (STATE.mode === '3.x') {
      const wantTokens = headers['x-return-tokens'] === 'true'
      return json({
        user: {
          id: 'u1', username: 'absuser', type: 'root',
          accessToken: STATE.accessToken,
          refreshToken: wantTokens ? STATE.refreshToken : null,
          // 3.x 的关键事实：这里**没有** legacy token 字段
        },
      })
    }
    // 2.x：只有 user.token，没有 accessToken / refreshToken
    return json({ user: { id: 'u1', username: 'absuser', type: 'root', token: 'legacy-token' } })
  }

  if (pathOnly === '/auth/refresh') {
    STATE.refreshCalls++
    if (STATE.refreshFails) return json({ error: 'Invalid refresh token' }, 401)
    const got = headers['x-refresh-token']
    // 轮换语义：只有「当前有效的」refresh token 能换；旧值已被作废
    if (got !== STATE.refreshToken) return json({ error: 'Invalid refresh token' }, 401)
    STATE.accessToken = 'at-' + (Number(String(STATE.accessToken).split('-')[1]) + 1)
    STATE.refreshToken = 'rt-' + (Number(String(STATE.refreshToken).split('-')[1]) + 1)
    return json({
      user: {
        id: 'u1', username: 'absuser', type: 'root',
        accessToken: STATE.accessToken,
        refreshToken: STATE.refreshToken,   // 带 x-refresh-token 头请求时返回轮换后的新值
      },
    })
  }

  // 业务接口：token 放 query（GET）或 Bearer 头（非 GET）
  const token = parsed.searchParams.get('token') || String(headers.Authorization || '').replace(/^Bearer /, '')
  if (STATE.force401Times > 0) {
    STATE.force401Times--
    return json({ error: 'Unauthorized' }, 401)
  }
  if (STATE.mode === '3.x' && token !== STATE.accessToken) return json({ error: 'Unauthorized' }, 401)
  if (STATE.mode === '2.x' && token !== 'legacy-token') return json({ error: 'Unauthorized' }, 401)

  if (pathOnly === '/api/me') return json({ username: 'absuser', mediaProgress: [] })
  if (pathOnly === '/api/libraries') return json({ libraries: [{ id: 'lib1', name: '有声书' }] })
  return json({})
}
globalThis.__MOCK_FETCH__ = fakeFetch

// ---------- 装载真代码（同 test-multisource.mjs 手法：替换 import/request） ----------
{
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/api.js'), 'utf8')
  const code = src
    .replace(/import \{ CapacitorHttp \} from '@capacitor\/core'/, 'const CapacitorHttp = null')
    .replace(/async function request\(url, \{ method = 'GET', headers = \{\}, data, timeout = DEFAULT_TIMEOUT \} = \{\}\) \{[\s\S]*?\n\}/,
      `async function request(url, { method = 'GET', headers = {}, data, timeout } = {}) {
        const r = globalThis.__MOCK_FETCH__(url, { method, headers, data })
        return { status: r.status, ok: r.ok, headers: r.headers, _data: r.data, _native: true }
      }`)
  fs.writeFileSync(path.join(ROOT, '.tmp-abs3-api-stub.mjs'), code)
}
{
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/servers.js'), 'utf8')
  const code = src
    .replace(/import \{ AbsApi, abs as absRaw \} from '\.\/api\.js'/, `import { AbsApi } from './.tmp-abs3-api-stub.mjs'\nconst absRaw = new AbsApi()`)
    .replace(/import \{ NavidromeApi \} from '\.\/navidrome\.js'/, `class NavidromeApi { configure(){} }\nconst __unusedNd = true`)
    .replace(/import \{ store, CONFIG_KEYS \} from '\.\/store\.js'/,
      `const mem = new Map()
export const __mem = mem
const store = {
  async get(k, d=''){ return mem.has(k) ? mem.get(k) : d },
  async set(k, v){ mem.set(k, String(v)) },
  async remove(k){ mem.delete(k) },
}
const CONFIG_KEYS = { server:'server', token:'token', absRefreshToken:'absRefreshToken', username:'username', ndServer:'ndServer', ndUser:'ndUser', ndPassword:'ndPassword', activeSource:'activeSource', kidPin:'kidPin' }`)
    .replace(/import\('\.\.\/app\.js'\)/, 'import(globalThis.__APP_STUB_URL__)')
  fs.writeFileSync(path.join(ROOT, '.tmp-abs3-servers-stub.mjs'), code)
  fs.writeFileSync(path.join(ROOT, '.tmp-abs3-app-stub.mjs'),
    `export const state = { items: [], itemsSrc: null, itemsLibraryId: null }\nglobalThis.__APP_STATE__ = state\n`)
  globalThis.__APP_STUB_URL__ = pathToFileURL(path.join(ROOT, '.tmp-abs3-app-stub.mjs')).href
}

const apiMod = await import(pathToFileURL(path.join(ROOT, '.tmp-abs3-api-stub.mjs')).href)
const srvMod = await import(pathToFileURL(path.join(ROOT, '.tmp-abs3-servers-stub.mjs')).href)
const { AbsApi } = apiMod
const { hub, __mem } = srvMod

// ---------- 断言 ----------
let pass = 0, failN = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { failN++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`) }
}
const newApi = () => new AbsApi()

// ===== 1. 3.x 登录 =====
console.log('\n=== 1. ABS 3.x 登录（修 0.18.0 的核心）===')
{
  resetState()
  const api = newApi()
  let user = null, err = null
  try { user = await api.login('http://h:13378', 'absuser', 'pw') } catch (e) { err = e }
  ok('不再抛「登录响应里没有 token」', !err, err && err.message)
  ok('登录成功', !!user)
  ok('token 取到 accessToken（不是 undefined）', api.token === 'at-1', 'got=' + api.token)
  ok('refreshToken 取到了', api.refreshToken === 'rt-1', 'got=' + api.refreshToken)
  const loginCall = CALLS.find(c => c.path === '/login')
  ok('登录请求带了 x-return-tokens: true', loginCall && loginCall.headers['x-return-tokens'] === 'true',
    loginCall && JSON.stringify(loginCall.headers))
  ok('ready 为真', api.ready === true)
}

// ===== 2. 2.x 向后兼容 =====
console.log('\n=== 2. ABS 2.x 向后兼容（不能回归老用户）===')
{
  resetState(); STATE.mode = '2.x'
  const api = newApi()
  let err = null
  try { await api.login('http://h:13378', 'absuser', 'pw') } catch (e) { err = e }
  ok('2.x 登录不报错', !err, err && err.message)
  ok('2.x 读 user.token', api.token === 'legacy-token', 'got=' + api.token)
  ok('2.x refreshToken 为空（没有该概念）', api.refreshToken === '')
  // 2.x 撞 401 不应该尝试续期，直接报请重新登录
  STATE.force401Times = 1
  let e2 = null
  try { await api.me() } catch (e) { e2 = e }
  ok('2.x 撞 401 → 提示重新登录（不走续期）', e2 && /重新登录/.test(e2.message), e2 && e2.message)
  ok('2.x 没有发出 /auth/refresh 请求', STATE.refreshCalls === 0, 'calls=' + STATE.refreshCalls)
}

// ===== 3. 3.x access token 过期 → 自动续期 + 重试 =====
console.log('\n=== 3. 3.x 撞 401 自动续期（access token 1 小时过期）===')
{
  resetState()
  const api = newApi()
  await api.login('http://h:13378', 'absuser', 'pw')
  STATE.force401Times = 1          // 下一次业务请求 401（模拟过期）
  let r = null, err = null
  try { r = await api.me() } catch (e) { err = e }
  ok('续期后业务调用成功（没有把 401 抛给用户）', !err && r && r.username === 'absuser', err && err.message)
  ok('确实发了一次 /auth/refresh', STATE.refreshCalls === 1, 'calls=' + STATE.refreshCalls)
  ok('access token 被更新', api.token === 'at-2', 'got=' + api.token)
  ok('refresh token 被轮换成新值', api.refreshToken === 'rt-2', 'got=' + api.refreshToken)
  ok('续期请求带的是 x-refresh-token 头', CALLS.find(c => c.path === '/auth/refresh').headers['x-refresh-token'] === 'rt-1')
}

// ===== 4. 轮换语义：旧 refresh token 必须作废 =====
console.log('\n=== 4. refresh token 轮换（旧值必须作废）===')
{
  resetState()
  const api = newApi()
  await api.login('http://h:13378', 'absuser', 'pw')
  STATE.force401Times = 1
  await api.me()
  ok('轮换后持有 rt-2', api.refreshToken === 'rt-2')
  // 模拟"没保存轮换后的新 token"的旧 bug：手动把 refreshToken 改回旧值
  const old = api.refreshToken
  api.refreshToken = 'rt-1'
  STATE.force401Times = 1
  let err = null
  try { await api.me() } catch (e) { err = e }
  ok('拿旧 refresh token 续期必然失败 → 提示重新登录', err && /重新登录/.test(err.message), err && err.message)
  api.refreshToken = old
}

// ===== 5. 并发去重 =====
console.log('\n=== 5. 并发去重（多个请求同时撞 401 只续期一次）===')
{
  resetState()
  const api = newApi()
  await api.login('http://h:13378', 'absuser', 'pw')
  STATE.force401Times = 3          // 三个并发请求全撞 401
  const results = await Promise.allSettled([api.me(), api.libraries(), api.me()])
  const allOk = results.every(r => r.status === 'fulfilled')
  ok('三个并发请求最终全部成功', allOk, JSON.stringify(results.map(r => r.status)))
  ok('只发了一次 /auth/refresh（不是三次）', STATE.refreshCalls === 1, 'calls=' + STATE.refreshCalls)
}

// ===== 6. 续期失败不无限重试 =====
console.log('\n=== 6. refresh token 也过期 → 明确报错、不递归 ===')
{
  resetState()
  const api = newApi()
  await api.login('http://h:13378', 'absuser', 'pw')
  STATE.refreshFails = true
  STATE.force401Times = 1
  let err = null
  try { await api.me() } catch (e) { err = e }
  ok('抛「登录已失效，请重新登录」', err && /重新登录/.test(err.message), err && err.message)
  ok('只尝试续期一次（没死循环）', STATE.refreshCalls === 1, 'calls=' + STATE.refreshCalls)
}

// ===== 7. 不递归续期 =====
console.log('\n=== 7. /auth/refresh 自身 401 不再触发续期 ===')
{
  resetState()
  const api = newApi()
  await api.login('http://h:13378', 'absuser', 'pw')
  STATE.refreshFails = true
  const r = await api._refresh()
  ok('_refresh() 返回 false（失败不抛）', r === false)
  ok('_refresh 内部只请求一次', STATE.refreshCalls === 1, 'calls=' + STATE.refreshCalls)
  ok('token 未被污染', api.token === 'at-1', 'got=' + api.token)
}

// ===== 8. servers.js 落盘 =====
console.log('\n=== 8. hub 落盘（token 必须持久化，否则重启被踢）===')
{
  resetState()
  __mem.clear()
  let err = null
  try { await hub.loginAbs('http://h:13378', 'absuser', 'pw') } catch (e) { err = e }
  ok('hub.loginAbs 成功', !err, err && err.message)
  ok('store 里存了 access token', __mem.get('token') === 'at-1', 'got=' + __mem.get('token'))
  ok('store 里存了 refresh token', __mem.get('absRefreshToken') === 'rt-1', 'got=' + __mem.get('absRefreshToken'))
  // 续期轮换后必须回写，否则下次续期用旧值被拒
  STATE.force401Times = 1
  await hub.abs.me()
  ok('续期轮换后 store 里的 refresh token 已更新为 rt-2', __mem.get('absRefreshToken') === 'rt-2', 'got=' + __mem.get('absRefreshToken'))
  ok('续期轮换后 store 里的 access token 已更新为 at-2', __mem.get('token') === 'at-2', 'got=' + __mem.get('token'))

  // restore：模拟 App 重启，用落盘值恢复后能直接发请求
  const api2 = new AbsApi()
  api2.configure(__mem.get('server'), __mem.get('token'), __mem.get('absRefreshToken'))
  let e2 = null
  try { await api2.me() } catch (e) { e2 = e }
  ok('用落盘值 restore 后请求正常', !e2, e2 && e2.message)

  // 登出清空
  await hub.logout('abs')
  ok('登出后 access token 被清', !__mem.has('token'))
  ok('登出后 refresh token 被清', !__mem.has('absRefreshToken'))
  ok('登出后客户端 refreshToken 归空', hub.abs.refreshToken === '')
}

// ===== 9. 反证：3.x 响应里确实没有 legacy token（确认测试夹具是对的）=====
console.log('\n=== 9. 夹具自检（3.x 响应真的没有 user.token）===')
{
  resetState()
  const api = newApi()
  const u = await api.login('http://h:13378', 'absuser', 'pw')
  ok('3.x 返回的 user 对象里没有 token 字段', !('token' in u) || u.token === undefined)
  ok('3.x 返回的 user 里有 accessToken 字段', typeof u.accessToken === 'string')
}

// ---------- 清理临时文件 ----------
for (const f of ['.tmp-abs3-api-stub.mjs', '.tmp-abs3-servers-stub.mjs', '.tmp-abs3-app-stub.mjs']) {
  try { fs.unlinkSync(path.join(ROOT, f)) } catch (_) {}
}

console.log('\n==============================================')
console.log(`结果：${pass} 通过 / ${failN} 失败`)
process.exit(failN ? 1 : 0)
