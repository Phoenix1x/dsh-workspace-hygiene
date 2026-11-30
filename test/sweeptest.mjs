/**
 * 回收逻辑集成测试（真实文件系统，隔离在系统临时目录里）。
 *
 * 运行：node test/sweeptest.mjs
 * 覆盖：显式标记被回收、宽泛旧规则不再命中、白名单保护、
 *       孤儿目录回收、活跃会话不回收、批次与 MANIFEST、turn-stopping 只清旧产物、
 *       空壳目录树被递归清掉、临时区根下散落文件被回收、不再创建空的 .dsh-hygiene、
 *       会话目录保留而空子目录被删、临时区空了连 .dsh-tmp 一起收掉。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.join(os.tmpdir(), 'dsh-hygiene-sweeptest-' + process.pid)
fs.rmSync(ROOT, { recursive: true, force: true })
fs.mkdirSync(ROOT, { recursive: true })

const OLD = Date.now() - 3 * 60 * 60 * 1000
const write = (rel, content, old = false) => {
  const p = path.join(ROOT, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
  if (old) fs.utimesSync(p, new Date(OLD), new Date(OLD))
  return p
}
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))
// 目录 mtime 会随增删子项更新，孤儿判定用的是它，所以测试里也要把目录改老
const ageDir = (rel) => { const p = path.join(ROOT, rel); fs.utimesSync(p, new Date(OLD), new Date(OLD)) }

write('_scratch_测试.ps1', 'x', true)
write('out.scratch.json', '{}', true)
write('验证配置.js', 'x', true)
write('测试缓存.js', 'x', true)
write('keep.md', '# 成果', true)
write('.dsh-tmp/orphan-old/x.txt', 'x', true)
write('.dsh-tmp/live-session/y.txt', 'x', true)
// 空壳孤儿目录：整棵树 0 个文件，嵌套三层。旧逻辑用单层 rmdirSync 删不掉，
// 会永久卡在 .dsh-tmp 里——这是「很多空文件夹」的主要来源。
fs.mkdirSync(path.join(ROOT, '.dsh-tmp/orphan-empty/A/B/C'), { recursive: true })
ageDir('.dsh-tmp/orphan-empty/A/B/C')
ageDir('.dsh-tmp/orphan-empty/A/B')
ageDir('.dsh-tmp/orphan-empty/A')
ageDir('.dsh-tmp/orphan-empty')
// 散落在临时区根目录、不属于任何会话的文件
write('.dsh-tmp/stray.txt', 'x', true)
ageDir('.dsh-tmp/orphan-old')
ageDir('.dsh-tmp')

const registered = []
const events = {}
const liveSessionId = 'live-session'
const fakeCtx = {
  logger: { info: () => {}, warn: (m) => console.log('   [warn]', m) },
  on: (n, f) => { events[n] = f; return () => {} },
  effect: () => () => {},
  inject: (d, cb) => cb({ shellEnv: { register: (x) => { registered.push(x); return () => {} } } }),
  get: (key) => key === 'workingDirectory' ? { get: () => ROOT } : undefined,
}
const mod = await import(new URL('../index.js', import.meta.url).href)
mod.apply(fakeCtx, { quarantineJunk: true, ageThresholdMs: 1800000, trashRetentionMs: 604800000, maxAutoBytes: 268435456 })

const sessionObj = (id) => ({ header: { id, cwd: ROOT }, id })
events['session/created'](sessionObj(liveSessionId))
await new Promise((r) => setTimeout(r, 500))

const fail = []
const ok = (cond, label) => { if (!cond) fail.push(label); console.log((cond ? 'PASS' : 'FAIL') + '  ' + label) }

ok(!exists('_scratch_测试.ps1'), '孤儿扫描：_scratch_ 前缀被回收（B5）')
ok(!exists('out.scratch.json'), '孤儿扫描：*.scratch.* 中缀被回收（B5）')
ok(exists('验证配置.js'), '孤儿扫描：宽泛的 验证*.js 不再被回收（B5 关键）')
ok(exists('测试缓存.js'), '孤儿扫描：宽泛的 测试*.js 不再被回收（B5 关键）')
ok(exists('keep.md'), '孤儿扫描：白名单 .md 不被回收')
ok(!exists('.dsh-tmp/orphan-old/x.txt'), '孤儿扫描：不活跃会话目录被回收（B4/验证4）')
ok(exists('.dsh-tmp/live-session/y.txt'), '孤儿扫描：活跃会话目录不被回收')
ok(!exists('.dsh-tmp/orphan-empty'), '孤儿扫描：整树无文件的空壳目录被递归删掉（B6）')
ok(!exists('.dsh-tmp/stray.txt'), '孤儿扫描：临时区根下的散落文件被回收（B6）')
ok(!exists('.dsh-hygiene'), '孤儿扫描：不再留下空的 .dsh-hygiene 目录（B6）')

const trashRoot = path.join(ROOT, '.dsh-trash')
const trashDirs = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : []
ok(trashDirs.length === 1, '恰好生成 1 个暂存批次 —— 实际: ' + JSON.stringify(trashDirs))
const batchDir = trashDirs.length ? path.join(trashRoot, trashDirs[0]) : null
ok(batchDir && fs.existsSync(path.join(batchDir, 'MANIFEST.md')), '批次内写入了 MANIFEST.md')
if (batchDir && fs.existsSync(path.join(batchDir, 'MANIFEST.md'))) {
  const man = fs.readFileSync(path.join(batchDir, 'MANIFEST.md'), 'utf8')
  console.log('\n--- MANIFEST ---')
  console.log(man)
  console.log('---\n')
}

fs.mkdirSync(path.join(ROOT, '.dsh-tmp', liveSessionId), { recursive: true })
write(`.dsh-tmp/${liveSessionId}/本轮新产物.txt`, 'new')
write(`.dsh-tmp/${liveSessionId}/上轮旧产物.txt`, 'old', true)
// 上一轮留下的空目录树（旧）与本轮刚建的空目录（新）：前者该删，后者该留。
fs.mkdirSync(path.join(ROOT, '.dsh-tmp', liveSessionId, '旧目录', 'deeper'), { recursive: true })
ageDir(`.dsh-tmp/${liveSessionId}/旧目录/deeper`)
ageDir(`.dsh-tmp/${liveSessionId}/旧目录`)
fs.mkdirSync(path.join(ROOT, '.dsh-tmp', liveSessionId, '新目录'), { recursive: true })
ageDir(`.dsh-tmp/${liveSessionId}`)
events['agent/turn-stopping']({ agent: { session: { header: { id: liveSessionId, cwd: ROOT }, id: liveSessionId } }, turn: 2 })
await new Promise((r) => setTimeout(r, 500))
ok(!exists(`.dsh-tmp/${liveSessionId}/上轮旧产物.txt`), 'turn-stopping：上一轮旧产物被回收')
ok(exists(`.dsh-tmp/${liveSessionId}/本轮新产物.txt`), 'turn-stopping：本轮新产物保留')
ok(!exists(`.dsh-tmp/${liveSessionId}/旧目录`), 'turn-stopping：上一轮的空目录树被删掉，不搬进暂存区（B6）')
ok(exists(`.dsh-tmp/${liveSessionId}/新目录`), 'turn-stopping：本轮刚建的空目录保留（年龄闸门）')
ok(exists(`.dsh-tmp/${liveSessionId}`), 'turn-stopping：会话目录本身保留，DSH_TMP 仍可写（B6）')

// 会话释放：最后的会话也走掉后，临时区清空就该连 .dsh-tmp 空壳一起收掉，
// 不在工作区留下一个没人用的空目录。
events['session/disposed']({ header: { id: liveSessionId, cwd: ROOT }, id: liveSessionId })
await new Promise((r) => setTimeout(r, 500))
ok(!exists(`.dsh-tmp/${liveSessionId}`), 'session/disposed：会话临时区被回收')
ok(!exists('.dsh-tmp'), 'session/disposed：临时区空了就连 .dsh-tmp 目录一起收掉（B6）')

console.log('\n===== ' + (fail.length === 0 ? '全部通过' : fail.length + ' 项失败') + ' =====')
if (fail.length) { fail.forEach((f) => console.log('  ✗ ' + f)); process.exitCode = 1 }
fs.rmSync(ROOT, { recursive: true, force: true })
console.log('测试目录已清理')
