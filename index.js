/**
 * dsh-workspace-hygiene — 工作区级临时文件卫生插件。
 *
 * 解决什么：agent 执行任务时在工作区根目录散落大量临时文件（验证脚本、测试
 * 脚本、截图、下载的文档、安装包），任务结束后无人清理，目录持续堆积。
 *
 * 五件事：
 *   1. 给模型 shell 注入 `DSH_TMP` 与 `DSH_WORKSPACE`，指向
 *      `<工作区>/.dsh-tmp/<session-id>/`，让"临时文件该放哪"有唯一答案。
 *   2. 把临时文件纪律作为一条 `<system-reminder>` 注入会话历史（每个会话一次）：
 *      落点、显式标记、收尾自查、反模式、临时根、回收机制。这样纪律随插件走，
 *      不再依赖工作区里的 AGENTS.md 承载。
 *   3. 会话释放时，把 `.dsh-tmp/` 下**已结束会话**的目录移入 `.dsh-trash/<批次>/`；
 *      超过保留期的暂存批次真删。
 *   4. 兜底：仅当命中**严格白名单模式**、路径位于工作区、且体积与年龄达标时，
 *      才移入暂存。绝不硬删，永远可还原。
 *   5. 每次回收写 `MANIFEST.md` 清单，供 agent 读取后呈现给用户。
 *
 * 安全姿态（宁漏不误删）：
 *   - 只软删除：一律 `fs.rename` 到同盘 `.dsh-trash/<批次>/`，附清单。
 *   - 白名单优先：`keep` 命中则连报告都不列。
 *   - 闭集规则：只有 `junk` 显式列出的模式会被回收，其他文件永不触碰。
 *   - 年龄闸门：必须比 `ageThresholdMs` 更旧，避免动到正在写入的产物。
 *   - 绝不触碰工作区之外、符号链接与 `.git`。
 *
 * 依赖策略：**只用 node: 内置模块**，不 import 任何 `@deepseek-ai/*` 包。
 * 这样插件在工作区内可独立加载，不受 peer 依赖解析影响（已实测该约束）。
 *
 * 测试：`test/smoke.mjs`（契约 + 约定下发）、`test/sweeptest.mjs`（回收集成）。
 *
 * @module dsh-workspace-hygiene
 */

import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

/** Cordis 插件名，用于 loader 诊断。 */
export const name = 'session-hygiene'

// 刻意不导出 `inject`：清理能力不依赖任何服务，缺失 shellEnv 也不该让插件停用。
// shellEnv 只在注册环境变量时用 `ctx.inject` 作可选依赖。

/** 每次回收最多处理的条目数。 */
const MAX_ITEMS = 200

/** 兜底扫描的最大递归深度。 */
const MAX_DEPTH = 4

/** 永不触碰的目录名（任意层级）——版本控制、依赖、以及本插件自己的目录。 */
const NEVER_TOUCH_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.dsh-tmp', '.dsh-trash', '.dsh-hygiene',
])

/** 永不触碰的文件名（任意层级）——指令文件由 agent 拥有。 */
const NEVER_TOUCH_FILES = new Set([
  'AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md', 'package.json',
])

/** 默认白名单：命中则永不回收。刻意宽，优先保护成果文件。 */
const DEFAULT_KEEP = [
  'AGENTS.md', 'AGENTS.local.md', 'README*', 'LICENSE*',
  '*.md', '*.txt', '*.json', '*.json5', '*.yml', '*.yaml', '*.toml',
  '*.png', '*.jpg', '*.jpeg', '*.webp', '*.svg', '*.gif',
  '*.docx', '*.xlsx', '*.pptx', '*.pdf',
]

/**
 * 显式临时标记。
 *
 * 命中这两个模式，等于作者**主动声明**「这是临时产物」。它的优先级高于
 * `keep` 里按扩展名的粗保护——否则 `out.scratch.json` 会被 `*.json` 挡下来，
 * 标记就白打了。反过来，没有标记的文件依旧只受 `keep` 保护，不受影响。
 */
const EXPLICIT_TEMP_MARKERS = ['_scratch_*', '*.scratch.*']

/**
 * 默认可回收模式（工作区相对路径，`*` 单层、`**` 任意层）。刻意保守。
 *
 * 判定临时产物**不靠猜文件名，靠显式标记**（与工作区 AGENTS.md 的命名约定一致）：
 * 只有 `_scratch_` 前缀与 `.scratch.` 中缀算可兜底回收的临时产物。
 *
 * 早期版本用过 `测试*` / `验证*` / `verify_*` 这类宽泛匹配，两头都不好：
 * 一头漏掉了 `修正配置2.js`、`复现重复.js`、`诊断状态块重复.js` 这类真实存在
 * 的一次性脚本；另一头又容易误伤将来可能长期保留的同名脚本。窄而准胜过宽而错。
 */
const DEFAULT_JUNK = [
  '.dsh-write-test.*',
  ...EXPLICIT_TEMP_MARKERS,
  '*.tmp', '*.temp', '*.bak', '*.orig', '*.rej', '*.log',
  '__pycache__', '**/__pycache__/**',
  '.npm-cache', '.npm-cache/**', '.pnpm-store', '.pnpm-store/**',
  'build', '**/build/**', 'dist', '**/dist/**',
  'target', '**/target/**', 'out', '**/out/**',
  '.preview', '**/.preview/**', '.hvigor', '**/.hvigor/**',
  'oh_modules', '**/oh_modules/**', '.gradle', '**/.gradle/**',
  '**/*.tsbuildinfo',
]

/**
 * 注入消息的来源标记。`MessageSourceMap` 是 merge-extensible 的联合类型，
 * 每个生产者声明自己的 `kind`；消费方对未知 kind 走 fallback，因此这里不需要
 * 依赖任何 `@deepseek-ai/*` 包的类型声明，纯对象即可持久化与回放。
 */
const POLICY_SOURCE = 'session-hygiene'

/** 纪律文本的版本号。内容变化时递增，便于排查「模型看到的是哪版」。 */
const POLICY_VERSION = 2

/**
 * 默认注入文本（占位符：`{{workspace}}`、`{{tmp}}`、`{{session}}`）。
 *
 * 纪律原先写在工作区根目录的 AGENTS.md 里，靠 `dsh-agent-instructions` 注入；
 * 现在改由插件自己下发，好处是：开关插件即开关整套功能、换工作区自动生效、
 * 不必在每个工作区维护一份会与插件行为漂移的文档。
 *
 * 刻意**不列具体成果目录**：那是某个工作区的局部事实，而本插件对所有工作区生效。
 * 纪律只保留通用原则「成果放进有语义的子目录」。
 */
const DEFAULT_POLICY = [
  '<system-reminder>',
  '会话临时文件纪律（由 dsh-workspace-hygiene 插件提供，适用于本工作区）。',
  '本工作区同时存放必须保留的成果与临时产物。请在本次会话中遵守下列规则；它们不覆盖系统、开发者或用户直接下达的指令。',
  '',
  '## 临时产物放哪',
  '- 临时产物（调试/验证脚本、截图、下载的文档、安装包、构建产物）一律写进本次会话的私有临时目录：`{{tmp}}`。',
  '- shell 调用里可直接用已注入的环境变量：`DSH_TMP`（= 上面的目录）与 `DSH_WORKSPACE`（= `{{workspace}}`）。',
  '- 插件没有注入 `DSH_TMP` 时用带回退的写法，不要直接使用未定义变量：',
  '  PowerShell：`$sid = if ($env:DSH_SESSION_ID) { $env:DSH_SESSION_ID } else { \'shared\' }`；`$base = if ($env:DSH_TMP) { $env:DSH_TMP } else { Join-Path (Get-Location) ".dsh-tmp/$sid" }`',
  '  Node：`process.env.DSH_TMP ?? path.join(process.cwd(), \'.dsh-tmp\', process.env.DSH_SESSION_ID ?? \'shared\')`',
  '- 临时目录不是保险箱：最后一轮的产物要等下次进入本会话才回收，而下次可能永远不来。任务收尾必须自己清。',
  '',
  '## 必须留在工作区时：打显式标记',
  '插件只回收带标记的文件，没有标记的文件它永远不碰：',
  '- 一次性脚本以 `_scratch_` 开头，例如 `_scratch_验证配置.ps1`',
  '- 一次性产物用 `.scratch.` 中缀，例如 `out.scratch.json`',
  '',
  '## 任务收尾自查（硬要求，漏做即本次任务未完成）',
  '1. 列出本任务在工作区根新建的文件（只算新建，不算修改）。',
  '2. 调试/验证/排查性质的直接删除；可能还要用的移进 `{{tmp}}` 并告知路径。',
  '3. 可保留的成果移进有语义的子目录，不要留在工作区根目录。',
  '4. 汇报里写明：删了什么、留下了什么、为什么。',
  '',
  '## 不要这样做',
  '- 不要在工作区根新建 `测试*.js`、`验证*.js`、`verify_*.js`、`诊断*.js`、`*.tmp`、`*.log` 这类一次性脚本或产物。',
  '- 不要在工作区根下载安装包、抓取文档、跑构建——都放进临时目录。',
  '- 不要用「写探针文件看沙箱是否可写」这类手法留垃圾；确实需要时写进临时目录。',
  '- 不要把浏览器 `--user-data-dir` 指向临时目录（Edge/Chrome 的 profile 单个就能涨到几百 MB）；要用无头浏览器，profile 放系统临时目录，用完删。',
  '',
  '## 临时根',
  '插件按每个会话自己的工作目录决定根，各目录独立治理：本会话根 = `{{workspace}}`，临时区 = `{{tmp}}`。在子目录/子项目里干活时，遵守该目录自己的 AGENTS.md。',
  '',
  '## 自动回收机制（了解即可）',
  '- 每轮结束：本会话临时区里早于上一轮结束时刻的条目移入 `.dsh-trash/<批次>/`（本轮刚写的保留，下一轮再清）。',
  '- 新会话创建：回收本工作区的孤儿临时目录，并真删超过保留期（默认 7 天）的暂存批次。',
  '- 兜底：带 `_scratch_` / `.scratch.` 标记的散落产物，满足年龄（默认 30 分钟）与体积（默认 256 MB）闸门时也会被回收。',
  '- 只软删除：判定结果一律移到 `.dsh-trash/<批次>/` 并写 `MANIFEST.md`（记原始相对路径与判定理由），超过保留期才真删；误判可在窗口期内移回。',
  '- 例外：空目录没有可还原的内容，回收时就地删掉，不进 `.dsh-trash`；`.dsh-tmp` 根下的散落文件也按孤儿回收。',
  '- 还原：先 `Get-ChildItem .dsh-trash -Recurse -Filter MANIFEST.md` 看清单，再把文件从 `.dsh-trash/<批次>/` 移回工作区。',
  '</system-reminder>',
].join('\n')

/** 行内配置默认值。 */
const DEFAULTS = {
  tmpDirName: '.dsh-tmp',
  trashDirName: '.dsh-trash',
  reportDirName: '.dsh-hygiene',
  maxAutoBytes: 268435456,
  ageThresholdMs: 1800000,
  trashRetentionMs: 604800000,
  quarantineJunk: true,
  keep: DEFAULT_KEEP,
  junk: DEFAULT_JUNK,
  policyEnabled: true,
  policyText: '',
}

/** 合并用户配置与默认值，并做类型兜底（不引入 schema 依赖）。 */
function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const merged = { ...DEFAULTS, ...input }
  return {
    tmpDirName: String(merged.tmpDirName),
    trashDirName: String(merged.trashDirName),
    reportDirName: String(merged.reportDirName),
    maxAutoBytes: Number.isFinite(merged.maxAutoBytes) ? merged.maxAutoBytes : DEFAULTS.maxAutoBytes,
    ageThresholdMs: Number.isFinite(merged.ageThresholdMs) ? merged.ageThresholdMs : DEFAULTS.ageThresholdMs,
    trashRetentionMs: Number.isFinite(merged.trashRetentionMs) ? merged.trashRetentionMs : DEFAULTS.trashRetentionMs,
    quarantineJunk: merged.quarantineJunk !== false,
    keep: Array.isArray(merged.keep) ? merged.keep.map(String) : DEFAULT_KEEP,
    junk: Array.isArray(merged.junk) ? merged.junk.map(String) : DEFAULT_JUNK,
    policyEnabled: merged.policyEnabled !== false,
    policyText: typeof merged.policyText === 'string' ? merged.policyText : '',
  }
}

/** 把一个 glob 段编译成 RegExp 源码：`*` 单层内任意，`?` 单字符。 */
function segmentToRegex(segment) {
  let out = ''
  for (const ch of segment) {
    if (ch === '*') out += '[^/\\\\]*'
    else if (ch === '?') out += '[^/\\\\]'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return out
}

/**
 * 极简 glob 匹配器，支持 `**`（任意层）与 `*`（单层内任意），大小写不敏感。
 * @param pattern - 斜杠分隔的模式。
 * @param value - 斜杠分隔的候选相对路径。
 * @returns 是否匹配。
 */
function globMatch(pattern, value) {
  const parts = pattern.replace(/\\/g, '/').split('/')
  const target = value.replace(/\\/g, '/').split('/')

  /** 递归匹配第 si 个模式段与第 ti 个路径段。 */
  function walk(si, ti) {
    if (si === parts.length) return ti === target.length
    const seg = parts[si]
    if (seg === '**') {
      for (let skip = ti; skip <= target.length; skip += 1) {
        if (walk(si + 1, skip)) return true
      }
      return false
    }
    if (ti >= target.length) return false
    if (!new RegExp(`^${segmentToRegex(seg)}$`, 'i').test(target[ti])) return false
    return walk(si + 1, ti + 1)
  }

  return walk(0, 0)
}

/** 任一模式命中即为真；无斜杠的模式同时按 basename 匹配。 */
function matchesAny(patterns, relativePath, basename) {
  for (const pattern of patterns) {
    if (globMatch(pattern, relativePath)) return true
    if (!pattern.includes('/') && globMatch(pattern, basename)) return true
  }
  return false
}

/** 保证目录存在；失败返回 false 而不抛。 */
function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    return true
  } catch {
    return false
  }
}

/**
 * 是否是符号链接或 NTFS 目录联接（junction）。
 *
 * 这类条目可能指回祖先目录，递归遍历会无限深，也可能让"移动"操作作用到
 * 目标内容上，因此一律跳过。Node 的 `Dirent.isSymbolicLink()` 在 Windows 上
 * 对 junction 同样返回 true。
 * @param entry - `readdirSync(withFileTypes)` 返回的 Dirent。
 * @returns 是重解析点则为 true。
 */
function isReparsePoint(entry) {
  return entry.isSymbolicLink()
}

/** 一个短且唯一的批次名：时间戳 + 随机后缀。 */
function newBatchName() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const salt = createHash('sha1').update(`${process.hrtime.bigint()}`).digest('hex').slice(0, 6)
  return `${stamp}-${salt}`
}

/**
 * 同盘移动；跨盘时退化为「复制后删除」。返回最终落点或 undefined。
 *
 * `errorOnExist: true` 是刻意的：暂存目标若已存在，说明判定出了问题，
 * 此时宁可放弃并保留原文件，也不覆盖。
 */
function moveInto(from, to) {
  try {
    ensureDir(path.dirname(to))
    fs.renameSync(from, to)
    return to
  } catch {
    try {
      fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true })
      fs.rmSync(from, { recursive: true, force: true })
      return to
    } catch {
      // 移动失败就彻底放弃：宁漏不误删，也不留半成品。
      try { fs.rmSync(to, { recursive: true, force: true }) } catch { /* 忽略 */ }
      return undefined
    }
  }
}

/** 目录体积与文件数（有界遍历）。 */
function measure(target) {
  let bytes = 0
  let files = 0
  const stack = [target]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (isReparsePoint(entry)) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { stack.push(full); continue }
      try {
        bytes += fs.statSync(full).size
        files += 1
      } catch { /* 忽略不可读项 */ }
    }
  }
  return { bytes, files }
}

/**
 * 判断一棵目录树里**有没有任何文件**（含不可安全删除的条目）。
 *
 * 只用于「能不能整棵删掉」的前置判断，因此把任何不确定性都判成"非空"：
 * 读不了的目录、重解析点、`excludeDirs` 命中的名字，全都视为有内容。
 * @param dir - 目录绝对路径。
 * @param excludeDirs - 视为「有内容」的目录名集合。
 * @returns 整树只有空目录且都可删时为 true。
 */
function isEmptyTree(dir, excludeDirs) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (isReparsePoint(entry)) return false
    if (!entry.isDirectory()) return false
    if (excludeDirs !== undefined && excludeDirs.has(entry.name)) return false
    if (!isEmptyTree(path.join(dir, entry.name), excludeDirs)) return false
  }
  return true
}

/**
 * 删除一棵「整树不含任何文件」的目录（含自身）。
 *
 * 为什么不直接用 `fs.rmdirSync`：它只能删**完全为空**的单层目录，遇到嵌套
 * 空壳（`a/b/c` 三层都没有文件）会以 ENOTEMPTY 失败。旧逻辑据此直接放弃，
 * 于是 `.dsh-tmp` 里永久残留一棵棵空目录树——这正是「很多空文件夹」的主因。
 *
 * 空目录没有可还原的内容，因此**不进暂存区**，就地删掉：往 `.dsh-trash`
 * 搬空目录只会把垃圾从一个地方挪到另一个地方。
 * @param dir - 目录绝对路径。
 * @param excludeDirs - 视为「有内容」的目录名集合。
 * @returns 是否删除。
 */
function dropEmptyTree(dir, excludeDirs) {
  if (!isEmptyTree(dir, excludeDirs)) return false
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 自底向上删掉 `dir` 内部变空的子目录（**保留 `dir` 自身**）。
 *
 * 用于活跃会话的临时区：条目被暂存后，原来装着它们的父目录可能变空，
 * 但会话目录本身必须留着——`DSH_TMP` 指向它，删掉会让后续 shell 写文件失败。
 * @param dir - 目录绝对路径。
 * @param options - `olderThan` 年龄闸门（只删比它旧的空目录，保护本轮刚建的
 *   目录）；`excludeDirs` 不进入也不删除的目录名集合。
 * @returns 删除的目录数，以及 `dir` 自身当前是否已空。
 */
function pruneEmptyDirs(dir, options = {}) {
  const { olderThan = undefined, excludeDirs = undefined } = options
  let removed = 0

  /** 递归清空 `current` 的空子目录；返回 `current` 是否已无可保留内容。 */
  function walk(current) {
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return false
    }
    let empty = true
    for (const entry of entries) {
      if (isReparsePoint(entry)) { empty = false; continue }
      if (!entry.isDirectory()) { empty = false; continue }
      if (excludeDirs !== undefined && excludeDirs.has(entry.name)) { empty = false; continue }
      const full = path.join(current, entry.name)
      if (!walk(full)) { empty = false; continue }
      // 子目录已清空。年龄闸门放在删除前：本轮刚 `mkdir` 的空目录可能是
      // agent 下一轮要写入的目标，这时删掉会让它写文件失败。
      if (olderThan !== undefined) {
        try {
          if (fs.statSync(full).mtimeMs >= olderThan) { empty = false; continue }
        } catch {
          empty = false
          continue
        }
      }
      try {
        fs.rmdirSync(full)
        removed += 1
      } catch {
        empty = false
      }
    }
    return empty
  }

  const empty = walk(dir)
  return { empty, removed }
}

/** 人类可读体积。 */
function human(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** 生成 Markdown 清单：这是用户与 agent 唯一需要读的东西。 */
function buildManifest(batch, items, skipped) {
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)
  const lines = [
    '# 临时文件暂存清单',
    '',
    `- 批次：\`${batch.name}\``,
    `- 时间：${new Date().toISOString()}`,
    `- 触发会话：\`${batch.sessionId ?? '(未知)'}\``,
    `- 工作区：\`${batch.workspace}\``,
    `- 暂存项：${items.length} 个，合计 ${human(totalBytes)}`,
    `- 真删保留期：${(batch.retentionMs / 86400000).toFixed(1)} 天`,
    '',
    '这些文件**没有被删除**，只是移动到了暂存目录，可随时还原。',
    '',
    '| # | 原相对路径 | 大小 | 类型 | 判定理由 |',
    '|---|---|---|---|---|',
  ]
  items.forEach((item, index) => {
    lines.push(`| ${index + 1} | \`${item.from}\` | ${human(item.bytes)} | ${item.kind} | ${item.reason} |`)
  })
  if (skipped.length > 0) {
    lines.push('', `## 因体积、年龄或数量跳过（${skipped.length} 项）`, '')
    skipped.slice(0, MAX_ITEMS).forEach((entry) => {
      lines.push(`- \`${entry.from}\` — ${entry.reason}`)
    })
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * 工作区卫生：注入 `DSH_TMP`，在会话释放时回收临时产物。
 * @param ctx - 拥有本插件的 Cordis 上下文。
 * @param rawConfig - cordis.patch.yml 传入的配置（可为空）。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  // 插件是 profile 级挂载，同一进程里不同会话的工作目录可能不同。
  // 因此根目录按会话自己的 cwd 取，而不是用单一常量——否则多工作区下会张冠李戴。
  const fallbackRoot = process.cwd()

  /**
   * 读取会话 id，兼容两种形态。
   *
   * `session/created` 与 `session/disposed` 派发的是 `Session` 实例：既可从
   * `session.header.id` 取，也可用 `session.id` 这个 getter。恢复出来的会话
   * `header` 可能不完整，所以两条路都要试。
   * @param session - Session 实例（可能已被回收成 undefined）。
   * @returns 非空字符串则为会话 id，否则 undefined。
   */
  function sessionIdOf(session) {
    const id = session?.header?.id ?? session?.id
    return typeof id === 'string' && id.length > 0 ? id : undefined
  }

  /**
   * 某个会话对应的根目录。
   *
   * 优先问 `workingDirectory` 服务——签名 `get(session): string`，描述是
   * 「读取已提交的目录，无文件系统 IO」，比 `header.cwd` 可靠：后者是可选字段，
   * 从日志恢复的会话可能根本没有。服务不可用（精简组装、旧版本）时逐级回退。
   * @param session - Session 实例。
   * @returns 绝对路径。
   */
  function rootOf(session) {
    try {
      const workingDirectory = ctx.get?.('workingDirectory')
      if (workingDirectory !== undefined && typeof workingDirectory.get === 'function') {
        const resolved = workingDirectory.get(session)
        if (typeof resolved === 'string' && resolved.length > 0) return path.resolve(resolved)
      }
    } catch {
      // 服务存在但调用失败（例如传入的不是 live Session）：静默回退，绝不外抛。
    }
    const cwd = session?.header?.cwd
    return path.resolve(typeof cwd === 'string' && cwd.length > 0 ? cwd : fallbackRoot)
  }

  /** 活跃会话：`cwd → Set<sessionId>`；`.dsh-tmp` 子目录据此判定是否孤儿。 */
  const liveByWorkspace = new Map()

  /**
   * 递归遍历时整体跳过的目录名。
   *
   * 除硬编码的版本控制与依赖目录外，还要包含本插件自己的三个目录——否则
   * 兜底扫描会走进 `.dsh-trash`，把已经暂存的文件再暂存一次。
   */
  const ignoreDirs = new Set([
    ...NEVER_TOUCH_DIRS,
    config.tmpDirName,
    config.trashDirName,
    config.reportDirName,
  ])

  /** 维护活跃会话集合。 */
  function track(cwd, sessionId, add) {
    if (cwd === undefined || sessionId === undefined) return
    const key = path.resolve(cwd)
    const set = liveByWorkspace.get(key) ?? new Set()
    if (add) set.add(sessionId)
    else set.delete(sessionId)
    if (set.size === 0) liveByWorkspace.delete(key)
    else liveByWorkspace.set(key, set)
  }

  const logger = {
    info: (message) => { try { ctx.logger.info(message) } catch { /* 日志不可用则忽略 */ } },
    warn: (message) => { try { ctx.logger.warn(message) } catch { /* 日志不可用则忽略 */ } },
  }

  // ── 1. shell 环境：让"临时文件该放哪"有唯一答案 ───────────────────────────
  // shellEnv 是可选服务。用 ctx.inject 表达可选依赖，并对两种取用方式都做兜底：
  // 任何一环不被支持，都只降级为"没有 DSH_TMP"，绝不让插件加载失败。
  try {
    ctx.inject(['shellEnv'], (shellCtx) => {
      const registry = shellCtx?.shellEnv ?? shellCtx?.get?.('shellEnv')
      if (registry === undefined) {
        logger.warn('[session-hygiene] shellEnv 不可用，跳过 DSH_TMP 注入（清理能力不受影响）')
        return
      }
      registry.register({
        name: 'session-hygiene',
        variables: {
          DSH_TMP: { description: '本次会话的临时文件目录；会话结束后会被回收，请把所有临时产物写到这里。' },
          DSH_WORKSPACE: { description: '当前工作区根目录。' },
        },
        resolve: (execution) => {
          // 纯计算，**不做任何文件系统副作用**。
          // 早期版本在这里调 ensureDir()，等于每跑一条 shell 命令就建一次目录：
          // 既产生无谓 IO，在只读工作区或受限沙箱下还会直接失败。
          // 目录改由 `session/created` 与回收逻辑负责创建。
          try {
            const session = execution?.agent?.session
            const root = rootOf(session)
            const sessionId = sessionIdOf(session) ?? 'shared'
            return { DSH_TMP: path.join(root, config.tmpDirName, sessionId), DSH_WORKSPACE: root }
          } catch {
            // 取值失败也必须给出可用值，否则整条 shell 调用会因环境变量解析失败而中断。
            return {
              DSH_TMP: path.join(fallbackRoot, config.tmpDirName, 'shared'),
              DSH_WORKSPACE: fallbackRoot,
            }
          }
        },
      })
    })
  } catch (error) {
    logger.warn(`[session-hygiene] DSH_TMP 注入失败：${String((error && error.message) || error)}`)
  }

  // ── 2. 会话生命周期 ────────────────────────────────────────────────────────

  /** 每个会话上一次清扫的时刻。`agent/turn-stopping` 据此区分「本轮产物」与「历史产物」。 */
  const lastSweepBySession = new Map()

  /** 插件加载时刻，作为会话首次清扫的基准线。 */
  const pluginLoadedAt = Date.now()

  /**
   * 监听器兜底：把任何异常转成日志。
   *
   * `session/created` / `session/disposed` 都是**同步 emit**——监听器里抛出的异常
   * 会顺着 emit 传回发布/释放路径，可能打断会话发布。清理是纯附加能力，
   * 任何情况下都不该影响会话本身，所以每个监听器都必须包一层。
   * @param label - 出问题时要打出来的位置。
   * @param body - 监听器主体。
   * @returns 包装后的监听器。
   */
  function guard(label, body) {
    return (payload) => {
      try {
        body(payload)
      } catch (error) {
        logger.warn(`[session-hygiene] ${label} 处理失败（已忽略）：${String((error && error.message) || error)}`)
      }
    }
  }

  ctx.on('session/created', guard('session/created', (session) => {
    const sessionId = sessionIdOf(session)
    const root = rootOf(session)
    track(root, sessionId, true)
    // 拿不到会话 id 时不认识这个会话，`root` 很可能只是进程 cwd 的兜底值。
    // 此时再去做工作区级回收，等于拿进程目录当工作区扫——不认识的会话，
    // 什么都不动才安全。
    if (sessionId === undefined) return
    ensureDir(path.join(root, config.tmpDirName, sessionId))
    void purgeExpired(root)
    // 孤儿回收：此刻 liveByWorkspace 刚登记新会话，仍在集合里的都是活着的，
    // 其余 `.dsh-tmp/<id>` 就是上一次进程被强杀/断电时留下的。这是唯一不依赖
    // `session/disposed` 的兜底路径——那个事件在进程长期不重启时可能根本不派发。
    void Promise.resolve().then(() => sweepOrphanTmp(root))
  }))

  ctx.on('session/disposed', guard('session/disposed', (session) => {
    const sessionId = sessionIdOf(session)
    const root = rootOf(session)
    track(root, sessionId, false)
    if (sessionId === undefined) return
    // 会话已经结束，它的清扫基准线没有保留价值，别再让这张表随进程一起长大。
    lastSweepBySession.delete(sessionId)
    // `session/disposed` 是同步 emit：重活推到下一微任务，绝不阻塞 teardown。
    void Promise.resolve().then(() => runSweep(root, sessionId))
  }))

  ctx.on('agent/turn-stopping', guard('agent/turn-stopping', (payload) => {
    // 每轮答完都会走到这里，且是 serial + 可异步：不阻塞下一轮，也不影响对话。
    const session = payload?.agent?.session
    const sessionId = sessionIdOf(session)
    if (sessionId === undefined) return
    const root = rootOf(session)
    // 只清「上一轮结束前就已存在」的条目。本轮刚写的产物用户可能还要看，
    // 留到下一轮结束时再清——既做到每轮都清，又不会误删正在用的中间文件。
    const since = lastSweepBySession.get(sessionId) ?? pluginLoadedAt
    lastSweepBySession.set(sessionId, Date.now())
    void Promise.resolve().then(() => sweepSessionTmp(root, sessionId, since))
  }))

  // 插件卸载 / 进程收尾兜底。不要依赖 loader 的 `exit` 事件——本安装里无人派发。
  ctx.effect(() => () => {
    liveByWorkspace.clear()
    lastSweepBySession.clear()
  }, 'session-hygiene teardown')

  // ── 3. 回收实现 ───────────────────────────────────────────────────────────

  /**
   * 回收一个工作区的临时产物：收集 → 软删除到暂存批次 → 写清单。
   * @param cwd - 工作区根（已 resolve）。
   * @param sessionId - 触发本次回收的会话。
   */
  async function runSweep(cwd, sessionId) {
    try {
      // 先同步冻结候选清单，再执行可能较慢的移动：避免遍历过程中被并发修改。
      // 注意 `from` 必须是**工作区相对路径**，同名项的暂存目标才唯一。
      const items = []
      const skipped = []
      const batch = {
        name: newBatchName(),
        sessionId,
        workspace: cwd,
        retentionMs: config.trashRetentionMs,
      }
      const batchDir = path.join(cwd, config.trashDirName, batch.name)
      collectOrphanTmp(cwd, items, batchDir)
      if (config.quarantineJunk) collectJunk(cwd, items, skipped, batchDir)
      stageItems(cwd, batch, batchDir, items, skipped)
      tidyTmpRoot(cwd)
    } catch (error) {
      // 清理出错绝不能伤害会话。
      logger.warn(`[session-hygiene] 回收失败：${String((error && error.message) || error)}`)
    }
  }

  /**
   * 把已收集的候选移入暂存批次并写清单。候选为空时什么都不做（不建空批次）。
   * @param cwd - 工作区根。
   * @param batch - 批次元信息（name/sessionId/workspace/retentionMs）。
   * @param batchDir - 批次目录绝对路径。
   * @param items - 候选条目，每项须带 `absolute`、`to`、`from`、`reason`。
   * @param skipped - 因闸门跳过、只写进清单的条目。
   */
  function stageItems(cwd, batch, batchDir, items, skipped) {
    if (items.length === 0) return
    if (!ensureDir(batchDir)) return

    const staged = []
    for (const item of items) {
      if (moveInto(item.absolute, item.to) !== undefined) {
        staged.push(item)
        logger.info(`[session-hygiene] 暂存 ${item.from}（${item.reason}）`)
      }
    }
    if (staged.length === 0) {
      try { fs.rmSync(batchDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
      return
    }
    try {
      // 清单写在批次目录里，`reportDirName` 下从来没有任何文件。旧逻辑每次都
      // 在这里 `ensureDir(reportDir)`，等于每次回收都在工作区新建一个空目录——
      // 只增不写，纯垃圾。这里不再创建它；`purgeExpired` 仍会顺手收掉历史遗留。
      fs.writeFileSync(path.join(batchDir, 'MANIFEST.md'), buildManifest(batch, staged, skipped), 'utf8')
    } catch { /* 清单失败不影响暂存结果 */ }
    logger.info(`[session-hygiene] 本次暂存 ${staged.length} 项 → ${path.join(batchDir, 'MANIFEST.md')}`)
  }

  /**
   * 清扫**单个会话**临时区里「比 olderThan 更旧」的条目。
   *
   * 由 `agent/turn-stopping` 驱动。不整目录清空，是因为多轮对话里上一轮产出的
   * 中间文件这一轮可能还要用：只清早于上一轮结束时刻的，本轮产物原样保留。
   * @param cwd - 工作区根。
   * @param sessionId - 目标会话。
   * @param olderThan - 时间戳；mtime 不早于它的条目保留。
   */
  async function sweepSessionTmp(cwd, sessionId, olderThan) {
    try {
      const dir = path.join(cwd, config.tmpDirName, sessionId)
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      const batch = {
        name: newBatchName(),
        sessionId,
        workspace: cwd,
        retentionMs: config.trashRetentionMs,
      }
      const batchDir = path.join(cwd, config.trashDirName, batch.name)
      const items = []
      for (const entry of entries) {
        if (items.length >= MAX_ITEMS) break
        if (isReparsePoint(entry)) continue
        const absolute = path.join(dir, entry.name)
        let stats
        try {
          stats = fs.statSync(absolute)
        } catch {
          continue
        }
        if (stats.mtimeMs >= olderThan) continue
        const isDirectory = entry.isDirectory()
        // 空目录树没有可还原的内容，就地删掉而不是搬进暂存区——旧逻辑把它当
        // 普通条目整体 rename 过去，结果只是把空目录从 `.dsh-tmp` 挪到
        // `.dsh-trash`，会话目录里依旧层层空壳。
        if (isDirectory && dropEmptyTree(absolute, ignoreDirs)) continue
        const bytes = isDirectory ? measure(absolute).bytes : stats.size
        if (config.maxAutoBytes > 0 && bytes > config.maxAutoBytes) continue
        const relative = `${config.tmpDirName}/${sessionId}/${entry.name}`
        items.push({
          absolute,
          from: relative,
          to: path.join(batchDir, relative),
          bytes,
          kind: isDirectory ? '目录' : '文件',
          reason: '上一轮任务已结束，临时产物可回收',
        })
      }
      stageItems(cwd, batch, batchDir, items, [])
      // 条目被搬走后会留下空的父目录。只清本会话目录内部，**不删会话目录本身**：
      // `DSH_TMP` 指着它，删掉会让本会话后续的 shell 写入直接失败。
      const pruned = pruneEmptyDirs(dir, { olderThan, excludeDirs: ignoreDirs })
      if (pruned.removed > 0) logger.info(`[session-hygiene] 清掉 ${pruned.removed} 个空目录：${dir}`)
      ensureDir(dir)
    } catch (error) {
      logger.warn(`[session-hygiene] 会话临时区清扫失败：${String((error && error.message) || error)}`)
    }
  }

  /**
   * 回收工作区里所有**已不活跃**的会话临时目录（孤儿回收），外加一遍兜底 junk 扫描。
   *
   * 这是不依赖 `session/disposed` 的那条兜底路径：进程被强杀、断电、或者只是
   * 长期不重启时，`session/disposed` 可能根本不派发，而本函数在每次
   * `session/created` 时都会跑一遍。
   *
   * 年龄闸门用目录自身的 mtime：目录 mtime 会随增删子项而更新，因此「刚被动过」
   * 的目录会被保留到下次再收，避免误伤本进程刚创建、尚未登记完成的目录。
   * @param cwd - 工作区根。
   */
  async function sweepOrphanTmp(cwd) {
    try {
      const dir = path.join(cwd, config.tmpDirName)
      const batch = {
        name: newBatchName(),
        sessionId: '(启动时孤儿扫描)',
        workspace: cwd,
        retentionMs: config.trashRetentionMs,
      }
      const batchDir = path.join(cwd, config.trashDirName, batch.name)
      const items = []
      const skipped = []
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        entries = []
      }
      const live = liveByWorkspace.get(cwd) ?? new Set()
      const now = Date.now()
      for (const entry of entries) {
        if (items.length >= MAX_ITEMS) break
        if (isReparsePoint(entry)) continue
        if (live.has(entry.name)) continue
        const absolute = path.join(dir, entry.name)
        const isDirectory = entry.isDirectory()
        let stats
        try {
          stats = fs.statSync(absolute)
        } catch {
          continue
        }
        // 年龄闸门：太新的条目可能正是本进程刚创建的，留给下一次再收。
        if (now - stats.mtimeMs < config.ageThresholdMs) {
          skipped.push({
            from: `${config.tmpDirName}/${entry.name}`,
            reason: `过新：${((now - stats.mtimeMs) / 60000).toFixed(1)} 分钟 < 阈值 ${(config.ageThresholdMs / 60000).toFixed(0)} 分钟`,
          })
          continue
        }
        if (!isDirectory) {
          // 会话区是子目录，`.dsh-tmp` 根下的散落文件不属于任何会话，一并回收。
          const relative = `${config.tmpDirName}/${entry.name}`
          items.push({
            absolute,
            from: relative,
            to: path.join(batchDir, relative),
            bytes: stats.size,
            kind: '文件',
            reason: '散落在临时区根目录，不属于任何会话',
          })
          continue
        }
        // 整树无文件的空壳直接删：没有可还原的内容，也不该占着 `.dsh-tmp`。
        // 这里用递归判定 + 整树删除，取代旧逻辑里删不掉嵌套空壳的单层 rmdir。
        if (dropEmptyTree(absolute, ignoreDirs)) continue

        const measured = measure(absolute)
        if (config.maxAutoBytes > 0 && measured.bytes > config.maxAutoBytes) {
          skipped.push({
            from: `${config.tmpDirName}/${entry.name}`,
            reason: `过大：${human(measured.bytes)} > ${human(config.maxAutoBytes)}`,
          })
          continue
        }
        const relative = `${config.tmpDirName}/${entry.name}`
        items.push({
          absolute,
          from: relative,
          to: path.join(batchDir, relative),
          bytes: measured.bytes,
          kind: '临时区',
          reason: '会话已结束但目录残留，启动时回收',
        })
      }
      // 兜底 junk 扫描同样在启动时跑一遍：只靠 `session/disposed` 的话，
      // 根目录里带 `_scratch_` 标记的产物在「进程不重启 + 会话不释放」时永远收不到。
      if (config.quarantineJunk) collectJunk(cwd, items, skipped, batchDir)
      stageItems(cwd, batch, batchDir, items, skipped)
      tidyTmpRoot(cwd)
    } catch (error) {
      logger.warn(`[session-hygiene] 孤儿临时区回收失败：${String((error && error.message) || error)}`)
    }
  }

  /** `.dsh-tmp` 下已不活跃的会话目录与散落文件 → 暂存；空壳目录就地删。 */
  function collectOrphanTmp(cwd, items, batchDir) {
    const dir = path.join(cwd, config.tmpDirName)
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const live = liveByWorkspace.get(cwd) ?? new Set()
    for (const entry of entries) {
      if (items.length >= MAX_ITEMS) return
      if (isReparsePoint(entry)) continue
      if (live.has(entry.name)) continue
      const absolute = path.join(dir, entry.name)

      if (!entry.isDirectory()) {
        // 会话区是子目录，`.dsh-tmp` 根下的散落文件不属于任何会话，一并回收。
        let size = 0
        try {
          size = fs.statSync(absolute).size
        } catch {
          continue
        }
        const relative = `${config.tmpDirName}/${entry.name}`
        items.push({
          absolute,
          from: relative,
          to: path.join(batchDir, relative),
          bytes: size,
          kind: '文件',
          reason: '散落在临时区根目录，不属于任何会话',
        })
        continue
      }

      // 整树无文件的空壳直接删掉：它没有可还原的内容，而且单层 `rmdirSync`
      // 删不掉嵌套空壳，旧逻辑会让这种目录永久卡在 `.dsh-tmp` 里。
      if (dropEmptyTree(absolute, ignoreDirs)) continue

      const stats = measure(absolute)
      const relative = `${config.tmpDirName}/${entry.name}`
      items.push({
        absolute,
        from: relative,
        to: path.join(batchDir, relative),
        bytes: stats.bytes,
        kind: '临时区',
        reason: '会话已结束，临时区可回收',
      })
    }
  }

  /**
   * 若 `.dsh-tmp` 已空且本工作区没有活跃会话，就连这个空壳一起收掉。
   *
   * 只做 `rmdirSync`（目录非空即失败），所以天然安全；下次 `session/created`
   * 会重新创建。有活跃会话时绝不动它——`DSH_TMP` 正指着里面。
   * @param cwd - 工作区根（已 resolve）。
   */
  function tidyTmpRoot(cwd) {
    const live = liveByWorkspace.get(cwd)
    if (live !== undefined && live.size > 0) return
    try { fs.rmdirSync(path.join(cwd, config.tmpDirName)) } catch { /* 非空或不存在 */ }
  }

  /**
   * 递归找出命中严格闭集、且体积与年龄达标的条目。
   *
   * 只深入"本身就是可回收目标"的目录（如 `build`、`__pycache__`），
   * 白名单命中的目录整体跳过——这样既能覆盖 `TestApp26/entry/build`，
   * 又不会扫进用户成果目录。
   */
  function collectJunk(cwd, items, skipped, batchDir) {
    const now = Date.now()

    /** 深度优先遍历。 */
    function walk(dir, depth) {
      if (depth > MAX_DEPTH || items.length >= MAX_ITEMS) return
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (items.length >= MAX_ITEMS) return
        if (isReparsePoint(entry)) continue
        const absolute = path.join(dir, entry.name)
        const relative = path.relative(cwd, absolute).replace(/\\/g, '/')
        // 显式标记优先于 keep 的扩展名粗保护：`out.scratch.json` 必须能被收，
        // 否则 `keep` 里的 `*.json` 会让 `.scratch.` 这个标记形同虚设。
        const explicit = matchesAny(EXPLICIT_TEMP_MARKERS, relative, entry.name)

        if (entry.isDirectory()) {
          if (ignoreDirs.has(entry.name)) continue
          if (!explicit && matchesAny(config.keep, relative, entry.name)) continue
          const isTarget = matchesAny(config.junk, relative, entry.name)
          if (isTarget) {
            consider(absolute, relative, true)
            // 已整体回收/跳过的目标目录不再深入。
            continue
          }
          walk(absolute, depth + 1)
          continue
        }

        if (NEVER_TOUCH_FILES.has(entry.name)) continue
        if (!explicit && matchesAny(config.keep, relative, entry.name)) continue
        if (!matchesAny(config.junk, relative, entry.name)) continue
        consider(absolute, relative, false)
      }
    }

    /** 对单个候选做体积/年龄闸门后收下或记入跳过。 */
    function consider(absolute, relative, isDirectory) {
      let stats
      try {
        stats = fs.statSync(absolute)
      } catch {
        return
      }
      const ageMs = now - stats.mtimeMs
      if (ageMs < config.ageThresholdMs) {
        skipped.push({ from: relative, reason: `过新：${(ageMs / 60000).toFixed(1)} 分钟 < 阈值 ${(config.ageThresholdMs / 60000).toFixed(0)} 分钟` })
        return
      }
      // 空目录（比如空的 `build/`）没有可还原的内容，直接删，不进暂存区。
      if (isDirectory && dropEmptyTree(absolute, ignoreDirs)) return
      const size = isDirectory ? measure(absolute).bytes : stats.size
      if (config.maxAutoBytes > 0 && size > config.maxAutoBytes) {
        skipped.push({ from: relative, reason: `过大：${human(size)} > ${human(config.maxAutoBytes)}` })
        return
      }
      items.push({
        absolute,
        from: relative,
        // 保留相对目录结构，避免不同子目录下的同名项在暂存区互相覆盖。
        to: path.join(batchDir, relative),
        bytes: size,
        kind: isDirectory ? '目录' : '文件',
        reason: `命中兜底规则，已存在 ${(ageMs / 3600000).toFixed(1)} 小时`,
      })
    }

    walk(cwd, 0)
  }

  /** 删除超过保留期的暂存批次。 */
  async function purgeExpired(cwd) {
    const dir = path.join(cwd, config.trashDirName)
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const absolute = path.join(dir, entry.name)
      try {
        if (now - fs.statSync(absolute).mtimeMs < config.trashRetentionMs) continue
        fs.rmSync(absolute, { recursive: true, force: true })
        logger.info(`[session-hygiene] 已过保留期，删除暂存批次 ${entry.name}`)
      } catch { /* 忽略不可读项 */ }
    }
    // 批次都清空后把暂存区与清单目录一并收掉，不留空壳。
    // rmdirSync 在目录非空或不存在时抛错，正是我们要的行为。
    try { fs.rmdirSync(dir) } catch { /* 仍有内容或不存在 */ }
    try { fs.rmdirSync(path.join(cwd, config.reportDirName)) } catch { /* 仍有内容或不存在 */ }
  }

  // ── 4. 约定下发：把临时文件纪律作为一条 system-reminder 注入会话历史 ──────
  //
  // 为什么用 `agent/pre-step` 而不是 `ctx.systemPrompt.section()`：
  //   · 纪律只需随会话历史注入一次，系统提示段落却是每个请求都要重复付费；
  //   · 注入的是普通 user 角色消息，与原先 `AGENTS.md` 经
  //     `dsh-agent-instructions` 折入历史的方式一致，压缩、回放、恢复走同一条路。
  // 为什么不用 `agent.inject()`：它在 inbox 里排队，而第一个请求可能已经领取完
  // 批次；折入 `decision.messages` 才能保证「进入本 step 的批次」一定包含它。
  //
  // 监听器必须自己兜住所有异常：`agent/pre-step` 是 waterfall，抛错会中断整个
  // step（后果比清理失败严重得多），因此注入失败只记日志并原样返回 decision。

  /** 已在本次进程内注入过纪律的会话，避免每个 step 都去扫历史。 */
  const policySentSessions = new WeakSet()

  /** 判断一条消息是不是本插件注入的纪律。 */
  function isPolicyMessage(message) {
    return message?.source?.kind === POLICY_SOURCE
  }

  /** 会话历史里是否已有纪律（恢复会话后据此避免重复注入）。 */
  function sessionHasPolicy(session) {
    try {
      const nodes = session?.surface?.nodes
      if (nodes === undefined || nodes === null || typeof nodes[Symbol.iterator] !== 'function') return false
      for (const seq of nodes) {
        const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
        if (event?.type === 'user/message' && isPolicyMessage(event.data)) return true
      }
    } catch {
      // 历史不可读（旧版本、已压缩）时按未注入处理：多注入一次比永远不注入安全。
    }
    return false
  }

  /**
   * 用会话自己的根目录渲染纪律文本。
   * @param root - 会话工作目录。
   * @param sessionId - 会话 id；缺失时用 `shared`。
   * @returns 已替换占位符的注入文本。
   */
  function renderPolicyText(root, sessionId) {
    const template = config.policyText.trim().length > 0 ? config.policyText : DEFAULT_POLICY
    const tmp = path.join(root, config.tmpDirName, sessionId ?? 'shared')
    return template
      .replaceAll('{{workspace}}', root)
      .replaceAll('{{tmp}}', tmp)
      .replaceAll('{{session}}', sessionId ?? 'shared')
      .trim()
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    // `next()` 的异常属于 waterfall 语义（拒绝 / 取消），必须原样上抛，不能吞。
    const decision = await next()
    try {
      if (!config.policyEnabled) return decision
      // 拒绝步或空批次：不把自己的消息变成一次独立请求，等下一次真正有输入时再注入。
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages) || decision.messages.length === 0) {
        return decision
      }
      const session = payload?.agent?.session
      if (session === undefined) return decision
      if (policySentSessions.has(session)) return decision
      if (decision.messages.some(isPolicyMessage)) { policySentSessions.add(session); return decision }
      const claimed = Array.isArray(payload.messages) ? payload.messages : []
      if (claimed.some(isPolicyMessage)) { policySentSessions.add(session); return decision }
      if (sessionHasPolicy(session)) { policySentSessions.add(session); return decision }
      const text = renderPolicyText(rootOf(session), sessionIdOf(session))
      if (text.length === 0) return decision
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: POLICY_SOURCE, form: 'policy', version: POLICY_VERSION },
      }
      policySentSessions.add(session)
      // 折入已领取批次之后：直接提问在前，驱动追加的运行时上下文在后。
      const claimedIndex = decision.messages.findLastIndex((entry) => claimed.includes(entry))
      const messages = decision.messages.toSpliced(claimedIndex + 1, 0, message)
      logger.info('[session-hygiene] 已向本会话注入临时文件纪律')
      return { ...decision, messages }
    } catch (error) {
      logger.warn(`[session-hygiene] 纪律注入失败（已忽略）：${String((error && error.message) || error)}`)
      return decision
    }
  })
}
