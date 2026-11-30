/**
 * 插件契约冒烟测试（无需安装、无需真实会话）。
 *
 * 运行：node test/smoke.mjs
 * 覆盖：模块可加载、apply 不抛、shellEnv 注册、resolve 纯计算、
 *       workingDirectory 优先级与回退、三个事件已挂接、监听器异常不外泄。
 */
const mod = await import(new URL('../index.js', import.meta.url).href)
const { existsSync, rmSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const fail = []
const ok = (cond, label) => { if (!cond) fail.push(label); console.log((cond ? 'PASS' : 'FAIL') + '  ' + label) }

ok(mod.name === 'session-hygiene', '导出 name 正确')
ok(typeof mod.apply === 'function', '导出 apply 是函数')

const registered = []
const events = {}
let wdCalls = 0

// 假的 workingDirectory 服务：**固定**返回一个与 header.cwd 不同的路径，
// 这样才分得清插件到底用了哪条来源。
const fakeCtx = {
  logger: { info: () => {}, warn: () => {} },
  on: (name, fn) => { events[name] = fn; return () => {} },
  effect: () => () => {},
  inject: (deps, cb) => { cb({ shellEnv: { register: (def) => { registered.push(def); return () => {} } } }) },
  get: (key) => {
    if (key !== 'workingDirectory') return undefined
    return { get: () => { wdCalls += 1; return 'D:/from-working-directory' } }
  },
}

try { mod.apply(fakeCtx, {}); ok(true, 'apply() 不抛异常') }
catch (e) { ok(false, 'apply() 不抛异常 —— ' + e.message) }

const vars = Object.keys(registered[0]?.variables ?? {})
ok(vars.includes('DSH_TMP') && vars.includes('DSH_WORKSPACE'), '注册了 DSH_TMP 与 DSH_WORKSPACE')

// 「resolve 不得创建目录」这条只能对真实可写路径验证，用系统临时目录，绝不污染工作区。
const probeBase = join(tmpdir(), 'dsh-hygiene-smoke-' + process.pid)
const probeDir = join(probeBase, '.dsh-tmp', 'probe-should-not-exist')
rmSync(probeBase, { recursive: true, force: true })
registered[0].resolve({ agent: { session: { header: { id: 'probe-should-not-exist', cwd: probeBase } } } })
ok(existsSync(probeDir) === false, 'resolve() 不创建目录（B2）')

const before = wdCalls
const r2 = registered[0].resolve({ agent: { session: { header: { id: 'x', cwd: 'D:/from-header' } } } })
ok(wdCalls > before, 'rootOf() 优先调用 workingDirectory.get（B3）')
ok(r2.DSH_WORKSPACE.replace(/\\/g, '/') === 'D:/from-working-directory', '优先采用 workingDirectory 的值 —— 实际: ' + r2.DSH_WORKSPACE)

const names = Object.keys(events)
ok(names.includes('session/created'), '挂接 session/created')
ok(names.includes('session/disposed'), '挂接 session/disposed')
ok(names.includes('agent/turn-stopping'), '挂接 agent/turn-stopping（B4）')

let leaked = false
try { events['session/created'](undefined) } catch { leaked = true }
ok(!leaked, 'session/created 收到 undefined 不向外抛（B1）')
try { events['session/disposed'](undefined) } catch { leaked = true }
ok(!leaked, 'session/disposed 收到 undefined 不向外抛（B1）')
try { events['agent/turn-stopping']({}) } catch { leaked = true }
ok(!leaked, 'agent/turn-stopping 收到空 payload 不向外抛（B1）')

const r3 = registered[0].resolve({ agent: { session: { id: 'from-getter' } } })
ok(String(r3.DSH_TMP).endsWith('from-getter'), '能从 session.id getter 读会话 id（B1）')

// workingDirectory 缺失时的回退
const mod2 = await import(new URL('../index.js?fallback=1', import.meta.url).href)
const events2 = {}; const reg2 = []
mod2.apply({
  logger: { info: () => {}, warn: () => {} },
  on: (n, f) => { events2[n] = f; return () => {} },
  effect: () => () => {},
  inject: (d, cb) => cb({ shellEnv: { register: (x) => { reg2.push(x); return () => {} } } }),
  get: () => undefined,
}, {})
const r4 = reg2[0].resolve({ agent: { session: { header: { id: 'y', cwd: 'D:/fallback-header' } } } })
ok(r4.DSH_WORKSPACE.replace(/\\/g, '/') === 'D:/fallback-header', 'workingDirectory 缺失时回退 header.cwd —— 实际: ' + r4.DSH_WORKSPACE)

// ── 约定下发（agent/pre-step）──────────────────────────────────────────────
ok(names.includes('agent/pre-step'), '挂接 agent/pre-step（约定下发）')

const makeSession = (id) => ({ header: { id }, surface: { nodes: [] }, eventAt: () => undefined })
const claimedMessage = { id: 'claimed-1', role: 'user', content: [{ type: 'text', text: '干个活' }], source: { kind: 'user' } }
const callPreStep = (session, decision, claimed = []) => events['agent/pre-step'](
  { agent: { session }, messages: claimed, turn: 1, step: 1, signal: new AbortController().signal },
  async () => decision,
)

const session1 = makeSession('policy-session-1')
const d1 = await callPreStep(session1, { kind: 'enter', messages: [claimedMessage] }, [claimedMessage])
ok(d1.messages.length === 2, '首次 pre-step 注入一条纪律消息')
ok(d1.messages[0] === claimedMessage, '纪律消息排在已领取批次之后')
ok(d1.messages[1]?.source?.kind === 'session-hygiene', '注入消息带 session-hygiene 来源标记')
const policyText = String(d1.messages[1]?.content?.[0]?.text ?? '')
ok(policyText.includes('from-working-directory') && policyText.includes('.dsh-tmp'), '注入文本包含会话根目录与临时区路径')
ok(policyText.includes('任务收尾自查') && policyText.includes('_scratch_'), '注入文本包含收尾自查与显式标记约定')

const d2 = await callPreStep(session1, { kind: 'enter', messages: [claimedMessage] }, [claimedMessage])
ok(d2.messages.length === 1, '同一会话不重复注入')

const d3 = await callPreStep(makeSession('policy-session-3'), { kind: 'reject' }, [])
ok(d3.kind === 'reject', '拒绝步不注入')

const session4 = makeSession('policy-session-4')
session4.surface.nodes = [7]
session4.eventAt = (seq) => seq === 7
  ? { type: 'user/message', data: { id: 'h', role: 'user', content: [], source: { kind: 'session-hygiene' } } }
  : undefined
const d4 = await callPreStep(session4, { kind: 'enter', messages: [claimedMessage] }, [claimedMessage])
ok(d4.messages.length === 1, '历史已有纪律时不重复注入（恢复会话）')

let nextThrew = false
try {
  await events['agent/pre-step'](
    { agent: { session: makeSession('policy-session-5') }, messages: [] },
    async () => { throw new Error('boom') },
  )
} catch { nextThrew = true }
ok(nextThrew, 'next() 抛错时原样上抛，不吞 waterfall 语义')

// 关闭开关时不注入
const mod3 = await import(new URL('../index.js?policy=off', import.meta.url).href)
const events3 = {}
mod3.apply({
  logger: { info: () => {}, warn: () => {} },
  on: (n, f) => { events3[n] = f; return () => {} },
  effect: () => () => {},
  inject: (d, cb) => cb({ shellEnv: { register: () => () => {} } }),
  get: () => undefined,
}, { policyEnabled: false })
const d5 = await events3['agent/pre-step'](
  { agent: { session: makeSession('policy-session-6') }, messages: [] },
  async () => ({ kind: 'enter', messages: [claimedMessage] }),
)
ok(d5.messages.length === 1, 'policyEnabled:false 时不注入')

// 自定义文本与占位符替换
const mod4 = await import(new URL('../index.js?policy=custom', import.meta.url).href)
const events4 = {}
mod4.apply({
  logger: { info: () => {}, warn: () => {} },
  on: (n, f) => { events4[n] = f; return () => {} },
  effect: () => () => {},
  inject: (d, cb) => cb({ shellEnv: { register: () => () => {} } }),
  get: (key) => key === 'workingDirectory' ? { get: () => 'D:/custom-root' } : undefined,
}, { policyText: '自定义纪律：工作区={{workspace}}，临时区={{tmp}}' })
const d6 = await events4['agent/pre-step'](
  { agent: { session: makeSession('policy-session-7') }, messages: [] },
  async () => ({ kind: 'enter', messages: [claimedMessage] }),
)
const customText = String(d6.messages.find((m) => m.source?.kind === 'session-hygiene')?.content?.[0]?.text ?? '')
ok(customText.startsWith('自定义纪律') && customText.includes('custom-root'), 'policyText 覆盖生效且占位符被替换')

console.log('\n===== ' + (fail.length === 0 ? '全部通过' : fail.length + ' 项失败') + ' =====')
if (fail.length) { fail.forEach((f) => console.log('  ✗ ' + f)); process.exitCode = 1 }
