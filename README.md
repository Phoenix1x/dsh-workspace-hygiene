<p align="center">
  <img src="https://raw.githubusercontent.com/Phoenix1x/dsh-workspace-hygiene/main/assets/icon.png" width="96" alt="插件图标">
</p>

# dsh-workspace-hygiene

> DSH 工作区临时文件卫生插件：让「临时产物放哪、谁来收、怎么收」有唯一答案。

把 agent 会话产生的一次性文件治理整套收进插件——不靠每个项目重复写 AGENTS.md，
也不靠人记得清理。判定结果一律先软删除，随时可还原。

## 解决什么问题

<img src="https://raw.githubusercontent.com/Phoenix1x/dsh-workspace-hygiene/main/assets/screenshots/01-temp-and-trash.png" alt="回收前后：临时残留被移进 .dsh-trash，原始相对路径记在 MANIFEST.md 里" width="820">

agent 执行任务时会在工作区根目录散落大量临时文件——验证脚本、测试脚本、截图、
下载的文档、安装包、构建产物——任务结束后无人清理，目录持续堆积。
作者在一个长期使用的工作区里实测堆积到 **580 个文件 / 171 MB**。

根因有三个，插件分别处理：

1. **没有唯一答案回答「临时文件该放哪」** → 给每次 shell 调用注入 `DSH_TMP`，
   指向会话私有临时目录。
2. **约定本身没人下发** → 每个会话注入一条 `<system-reminder>` 纪律：落点、显式标记、
   收尾自查、临时根、回收机制。纪律随插件走，不再依赖工作区里的 `AGENTS.md`。
3. **没有人在会话结束时回收** → 在会话释放、每轮结束、新会话创建三个时机回收，
   并对散落项做兜底处理。

## 它具体做五件事

1. 给模型 shell 注入 `DSH_TMP`（= `<工作区>/.dsh-tmp/<会话 id>`）与 `DSH_WORKSPACE`。
2. 每个会话的第一次真正请求里折入一条临时文件纪律消息（每会话一次）。
3. 会话释放时，把 `.dsh-tmp/` 下**已结束会话**的目录移入 `.dsh-trash/<批次>/`；
   超过保留期的暂存批次真删。空目录没有可还原的内容，就地删掉——包括整树
   不含任何文件的嵌套空壳，不留空文件夹。
4. 兜底：仅当命中**严格闭集模式**、路径位于工作区、且体积与年龄达标时，才移入暂存。
   绝不硬删，永远可还原。
5. 每次回收写 `MANIFEST.md` 清单，供 agent 读取后呈现给用户。

## 安装

### 作为 bundle 安装（推荐）

通过 DSH 的 `plugin_manager` 安装本仓库目录的**绝对路径**：

```
plugin_manager install_bundle   target = <本仓库的绝对路径>
```

`install_bundle` 会把绝对路径交给 pnpm 的 `add`，记录成 `link:` 符号链接依赖。
因此仓库就是插件本体，改源码即改插件，不产生副本。

装成 bundle 后，插件出现在「设置 → 插件 → Installed」里，可开关、可配置、可卸载。
早期那种往 profile 的 `cordis.patch.yml` 手写裸 `insert` 的做法也能让插件跑起来，
但**不会出现在插件列表**——插件页列的是 bundle，不是 loader 里的裸行。

### 生效时机

默认 HMR 的 `root` 为空，**只监听配置、不监听包源码**。已 link 的包在文件变化后，
要等下一次 profile 重组合才会被替换：在「设置 → 插件」里把本插件关一下再开
（或保存一次配置）、修改 profile 的 `cordis.patch.yml`，都会触发重组合，
无需重启进程。重启当然也可以。只改源码而不做上述任一动作时，运行中的进程仍跑旧代码。

### 卸载 / 回滚

```
plugin_manager remove_bundle → dsh-workspace-hygiene
```

或从 profile 的 `package.json` 里删掉依赖条目与 `dsh.profile.bundles` 里对应的名字。

## 配置

所有可调项都在本仓库 `cordis.patch.yml` 的 `config` 里（该文件内有完整注释）。
保存即生效：插件以符号链接安装，HMR 约 2 秒内重新加载。

| 字段 | 默认 | 含义 |
|---|---|---|
| `tmpDirName` | `.dsh-tmp` | 会话私有临时目录名 |
| `trashDirName` | `.dsh-trash` | 软删除暂存区名 |
| `reportDirName` | `.dsh-hygiene` | 历史遗留清单目录名；清单现在写在批次目录里，不再创建此目录（保留字段用于忽略并清理旧版本残留） |
| `maxAutoBytes` | 256 MB | 单项自动回收的体积上限 |
| `ageThresholdMs` | 30 分钟 | 兜底规则要求的最小文件年龄 |
| `trashRetentionMs` | 7 天 | 暂存项真删前的保留期 |
| `quarantineJunk` | `true` | 是否启用兜底回收 |
| `policyEnabled` | `true` | 是否向每个会话注入临时文件纪律 |
| `policyText` | `''`（内置模板） | 自定义纪律文本，支持 `{{workspace}}` / `{{tmp}}` / `{{session}}` |
| `keep` | 见文件 | 白名单：命中则永不回收，连报告都不列 |
| `junk` | 见文件 | 可回收的严格闭集：不在列表里的文件永不回收 |

**根目录无需配置**：插件按每个会话自己的 `cwd` 决定根，因此在多个工作区并行
使用时各自独立。`.dsh-tmp`、`.dsh-trash` 都落在该会话的工作目录下。

> 注意由此带来的后果：工作区里**每个**含 `.dsh-tmp` 的子目录都会被独立治理。
> 例如工作区 `<ws>` 下同时存在 `<ws>/.dsh-tmp/` 与 `<ws>/子项目/.dsh-tmp/` 两个根，
> `.dsh-trash` 也各在各的目录下。

**建议**：先按你的实际成果目录扩充 `keep`。这是保护成果最有效的手段。

## 约定下发：纪律不再写在工作区

插件的 `agent/pre-step` 监听器会在每个会话的**第一次真正请求**里折入一条
user 角色消息（`source.kind = 'session-hygiene'`，用 `<system-reminder>` 包裹）。
内容就是完整的临时文件纪律：落点、`_scratch_` / `.scratch.` 标记、任务收尾自查、
不要这样做、临时根、自动回收机制。

几个刻意的选择：

- **不进系统提示**：纪律只需一次，系统提示却是每个请求都重复付费。
- **不是 `agent.inject()`**：inbox 排队可能晚于首个请求；折入 `decision.messages`
  才能保证首个请求一定带上它。
- **每会话一次**：进程内按会话去重；恢复的旧会话会扫一遍历史，已有同 kind 消息就不再注入。
- **注入失败只记日志**：`agent/pre-step` 是 waterfall，抛错会中断整个 step，
  所以监听器内部整体兜 catch 并原样返回 decision。
- **文本可配置**：`policyText` 留空用内置模板；占位符 `{{workspace}}` / `{{tmp}}` /
  `{{session}}` 由插件按会话替换。
- **不列具体成果目录**：插件对所有工作区生效，纪律只保留「成果放进有语义的子目录」
  这类通用原则，避免把某个工作区的目录清单灌给其他项目。

## 设计原则：只软删除

判定结果一律 `fs.rename` 到同盘 `.dsh-trash/<批次>/`，并写一份 `MANIFEST.md`
记录原始相对路径与判定理由。**超过保留期（默认 7 天）才真删。**

所以任何一次误判都是可还原的：把文件从 `.dsh-trash/<批次>/` 移回工作区即可。

**唯一的例外是空目录**：空目录没有可还原的内容，回收时就地删掉，不搬进暂存区。
其中包括「整树不含任何文件」的嵌套空壳（`a/b/c` 三层全空）——这类目录用单层
`rmdir` 删不掉，旧版本会让它们永久卡在 `.dsh-tmp` 里。活跃会话的临时目录本身
永远保留（`DSH_TMP` 指着它）；只有所有会话都结束后，空的 `.dsh-tmp` 才会被收掉。

## 四层防护，防止误删成果

<img src="https://raw.githubusercontent.com/Phoenix1x/dsh-workspace-hygiene/main/assets/screenshots/02-four-layers.png" alt="四层防护：严格闭集、keep 白名单、年龄与体积闸门、只软删除" width="820">

| 层 | 机制 | 作用 |
|---|---|---|
| 1 | `keep` 白名单 | 命中则**连报告都不列**，彻底不碰。默认含 `*.md` / `*.txt` / `*.json` / `*.png` 等 |
| 2 | `junk` 严格闭集 | **不在列表里的文件永不回收**。不做启发式猜测 |
| 3 | 年龄闸门 | 文件必须比 `ageThresholdMs`（默认 30 分钟）更旧，避免动到正在写入的产物 |
| 4 | 体积闸门 | 超过 `maxAutoBytes`（默认 256 MB）只列报告不动手 |

**例外（刻意为之）**：`_scratch_*` 与 `*.scratch.*` 这两个**显式临时标记**的优先级
高于 `keep` 的文件名/扩展名匹配。否则 `out.scratch.json` 会被 `keep` 里的 `*.json`
抢先保护，标记就形同虚设。没有标记的文件不受影响。

另有硬编码的永不触碰项：`.git`、`node_modules`、`AGENTS.md`、`CLAUDE.md`、
符号链接、以及工作区之外的任何路径。

## 临时产物的判定方式：读标记，不猜名字

| 做法 | 示例 | 说明 |
|---|---|---|
| 首选 | 写进 `.dsh-tmp/<会话 id>/` | 根本不产生待判定的文件 |
| 留在工作区的脚本 | `_scratch_验证配置.ps1` | `_scratch_` 前缀 |
| 留在工作区的产物 | `out.scratch.json` | `.scratch.` 中缀 |

早期版本用过 `测试*` / `验证*` / `verify_*` 这类宽泛匹配，已移除：它们既漏掉了
`修正配置2.js`、`复现重复.js` 这类真实的一次性脚本，又容易误伤将来可能长期保留的
同名文件。窄而准胜过宽而错。

## 回收时机

| 时机 | 做什么 |
|---|---|
| `session/created` | 建本会话临时目录；回收该工作区的孤儿临时目录（含空壳目录与散落文件）；对过期暂存批次执行真删 |
| `agent/pre-step` | 本会话首次真正请求时折入纪律消息（之后不再注入） |
| `agent/turn-stopping` | 清理本会话临时区里**早于上一轮结束时刻**的条目（本轮刚写的保留），并删掉因此变空的子目录 |
| `session/disposed` | 再清一次作补充；临时区清空后连 `.dsh-tmp` 空壳一起收掉 |

三段叠加的原因：`session/disposed` 在进程长期不重启时**可能根本不派发**，
只挂在它上面的清理等于把全部效果押在一个可能不来的信号上。
`agent/turn-stopping` 每轮都来，而 `session/created` 负责跨进程的孤儿兜底。

## 测试

两个可独立运行的脚本，不依赖 DSH 运行时，也不污染工作区
（测试目录建在系统临时目录，跑完自删）：

```bash
node test/smoke.mjs       # 契约冒烟，27 项
node test/sweeptest.mjs   # 回收逻辑集成，19 项
```

| 脚本 | 覆盖 |
|---|---|
| `smoke.mjs` | 模块可加载、`apply` 不抛、注册两变量、`resolve` 纯计算、`workingDirectory` 优先级与回退、四个事件已挂接、监听器异常不外泄、兼容 `session.id` getter；约定下发：注入一次、位置在已领取批次之后、恢复会话不重复注入、拒绝步不注入、`next()` 异常上抛、`policyEnabled:false` 关闭、`policyText` 与占位符 |
| `sweeptest.mjs` | 显式标记被回收、旧宽泛规则不再命中、白名单保护、孤儿目录回收、活跃会话不回收、批次与 MANIFEST、`turn-stopping` 只清旧产物、整树无文件的空壳目录被递归删掉、临时区根下散落文件被回收、不再留下空的 `.dsh-hygiene`、清理后变空的子目录被删而会话目录保留、本轮新建的空目录不被误删、临时区空了连 `.dsh-tmp` 一起收掉 |

改完插件代码请两个都跑一遍。

## 生效后你会看到什么

- 每个新会话的第一次请求里，历史中会多出一条 `<system-reminder>` 纪律消息
  （来源标记 `session-hygiene`），在 GUI 的会话消息里也看得到。
- 每次 shell 调用多出 `DSH_TMP`（= `<工作区>/.dsh-tmp/<会话 id>`）与 `DSH_WORKSPACE`。
- 会话结束后，若回收了东西，出现 `.dsh-trash/<批次名>/MANIFEST.md`，内容形如：

```markdown
| # | 原相对路径 | 大小 | 类型 | 判定理由 |
|---|---|---|---|---|
| 1 | 验证配置.js | 2.9 KB | 文件 | 命中兜底规则，已存在 3.2 小时 |
```

- 日志里出现 `[session-hygiene] 本次暂存 N 项 → ...`。

## 已知局限（务必了解）

1. **`session/disposed` 不保证触发**。进程被强杀或断电时不会执行。缓解有两条：
   `agent/turn-stopping` 每轮都会清一次本会话临时区；`session/created` 时还会回收
   所有不活跃会话的孤儿目录（带 30 分钟年龄闸门）。因此残留最多撑到下次新会话。
2. **兜底扫描只看工作区内**。写到用户主目录、其他盘符的文件不覆盖。
3. **兜底规则是闭集**，不猜测。没打 `_scratch_` / `.scratch.` 标记的临时产物
   **永远不会**被回收——这是刻意的取舍：宁可漏清，不可误删。
   所以「忘了清」的东西只能靠人/agent 自己清，插件不背这个锅。
4. **`agent/turn-stopping` 有延迟语义**。它清的是「早于上一轮结束时刻」的条目，
   不是「本轮刚写的」。这是刻意的：多轮任务里上一轮的中间产物这一轮可能还要用，
   整目录清空会误删。代价是最后一轮的产物要等下次进入该会话才清，或者靠兜底。
5. **浏览器 profile 目录会撑爆体积**。把 `--user-data-dir` 指向 `.dsh-tmp/` 时，
   Edge/Chrome 会在里面生成数百 MB 的 profile（含扩展副本）。要用无头浏览器，
   profile 请放系统临时目录。
6. **关掉 `policyEnabled` 只影响新会话**。纪律已经进入历史的会话无法改写，
   那条消息仍留在里面；新会话不再注入。
7. **纪律文本占一次性 token**。默认模板约 2 KB，每个会话付一次；
   嫌长就关掉 `policyEnabled`，或把 `policyText` 改成更短的版本。
8. **空目录回收同样受年龄闸门约束**。刚结束的会话（默认 30 分钟内）留下的空目录
   要等下一次孤儿扫描才清。这是刻意的：agent 本轮刚 `mkdir` 的空目录可能是下一轮
   要写入的目标，不能当垃圾删掉。活跃会话自己的临时目录始终保留；只有在所有会话
   都结束、临时区确实空了之后，`.dsh-tmp` 这个空壳才会被收掉。

## 还原被回收的文件

```powershell
# 看清单
Get-ChildItem .dsh-trash -Recurse -Filter MANIFEST.md
# 还原单项
Move-Item .dsh-trash/<批次>/root-scripts/_scratch_验证配置.ps1 .\
# 批量还原
Get-ChildItem .dsh-trash/<批次>/root-scripts -File | Move-Item -Destination .
```

或者直接删除整个 `.dsh-trash/<批次>/` 表示确认不要。

## 依赖与兼容

- 只使用 `node:crypto` / `node:fs` / `node:path` 三个内置模块，
  **不 import 任何 `@deepseek-ai/*` 包**，也不需要声明 peer 依赖。
  因此插件不受工作区里有无 `node_modules` 的影响。
- 需要 DSH 提供 `shellEnv` 服务（可选依赖）：缺失时插件仍加载，只是不注入环境变量。
- 仅使用标准 Cordis 事件与 `fs.rename`，跨平台可用（Windows 下同盘 rename 为原子操作）。

## License

MIT
