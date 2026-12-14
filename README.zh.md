# dsh-skill-router

[English](README.md) | **中文**

DeepSeek Harness 技能路由器：把长尾技能移出模型目录，但**不让它们变成找不到的坟场**；从 **0.3.0** 起，在每条新任务到达时**自动检索并注入候选路由卡**；从 **0.4.0** 起升级为可信供给链：加载前校验 SKILL.md SHA-256、整个技能目录指纹与隔离状态、静态安全守卫、Watchdog 索引自愈、项目/自定义来源、泛化澄清与可复跑评测。

## 它解决什么问题

DSH 会把每个「模型可调用」的技能以 `name + description` 一行注入每个会话——设计是对的（模型只挑它看得见的），但成本随技能数线性增长，而且没有任何总量预算。本机 2026-11-13 实测：

| 指标 | 数值 |
|---|---|
| 目录里模型可调用的技能 | **573** |
| 每次请求的目录字符 | **161,761**（≈ 43k token） |
| 1,557 个会话里真正被调用的 | **32 个（5.6%）** |
| 目录字符中付给「从未调用过的技能」的比例 | **94.2%** |

标准解法是给长尾技能加 `disable-model-invocation: true`。但这会带来两个副作用：

1. **模型彻底看不见它**——它不知道自己不知道什么，于是拿通用能力硬做；
2. **内置 `skill` 工具也加载不了它**——该工具要求 `modelInvocable`，会报 `not available for model invocation`。

本插件正好补这两个洞，并且在 0.3.0 里把「补洞」从被动改成主动。

## 十一个工具

| 工具 | 行为 |
|---|---|
| `search_skills(query, limit?)` | 检索已归档技能索引，结果带上游来源（`owner/repo#ref @sha`）。中英双语概念扩展 + BM25F 字段加权（名称/描述/正文标题/正文摘录）；`代码太绕想重构`、`grill me on my plan` 这类说法也能落到工程技能上，`幻灯片` 仍能找到 `html-ppt`。 |
| `load_skill(name, max_chars?)` | 按名字读技能正文，**不受 invocation 策略限制**；0.4.0 起加载前先过安全守卫：隔离区/索引隔离标记直接拒绝，索引记录的 SKILL.md SHA-256 与目录指纹（兄弟脚本/资源路径+大小+mtime）必须与磁盘一致（篡改/过期/脚本被换拒绝并提示重建）；拒绝路径穿越名；头部显示来源、资源目录、信任分级、哈希与安全提示。未进索引的本地活跃技能做隔离检查 + 静态扫描（block 拒绝）。 |
| `rebuild_skill_index(include_catalog?)` | 扫全部用户级来源根（含 `sources.json` 额外根）重建索引（schemaVersion 3）：写入 `sha256/dirSha256/dirFileCount/mtimeMs/size`；先做静态安全扫描并把 block 技能隔离（仍在索引中带 `quarantined:true` 标记、不参与检索/路由/加载，避免 Watchdog 误判漂移）；再用 `upstreams.json` 覆盖旧 sidecar 归因，禁用上游同时抑制旧归因；原子写，不依赖外部脚本。 |
| `archive_skills(names, reason?)` | 加一行 flag 移出目录，写账本；幂等。 |
| `restore_skills(names)` | 放回目录，**文件若被改过则拒绝**（不吞你的编辑）。 |
| `promote_skill(name, project_root?)` | 复制到 `<项目>/.dsh/skills/<name>`，只在该项目进目录；已存在拒绝，>2000 文件 / >50MB 拒绝。 |
| `demote_skill(name, project_root?)` | 只删账本记录过的那份副本。 |
| `route_preview(task, limit?)` | **只读预演**自动路由：返回候选、分数、匹配理由、是否需要澄清与完整路由卡预览；不注入上下文、不改统计/审计，用于调参和确认会否误触发。 |
| `skill_doctor()` | **只读健康诊断**：索引条数（含隔离数）、磁盘 vs 索引漂移（缺失/哈希过期/漏收）、隔离区、上次扫描摘要、Watchdog 快照、本进程路由/加载/重建统计与平均耗时、最近审计事件。 |
| `skill_sources()` | 只读列出来源：当前生效的用户级/项目级技能根（含是否存在与技能目录计数）、`sources.json` 状态、`upstreams.json` 上游仓库与锁定的完整 commit、改名映射/禁用项。 |
| `release_quarantine(name, reason?)` | 维护者审查/修复被隔离技能内容后，显式释放隔离并立即重建索引（重新静态扫描：仍有高危会再次隔离，已修复则恢复可检索/加载）；写入审计。**不是忽略告警的开关**。 |

`archive`/`restore` 成对，`promote`/`demote` 成对。**不删任何技能。**

## 自动路由（0.3.0 新增）

DSH 内核只把 `modelInvocable` 的技能列进目录，且是否调用仍由模型自行决定；被归档的长尾技能对它是不可见的。所以路由器在 `agent/pre-step` 上挂了一个监听器：

1. 每个步骤先调 `next()` 得到正常决策；只处理 **`source.kind === 'user'` 的当轮新消息与主代理派给子代理的 `agent-message` 任务**（技能目录、旧的技能注入、路由卡自身、子代理结算通知都不算），跳过显式 `/技能名` 手势。
2. 去掉代码块、URL 等噪音后，用双语 BM25F 对全部归档技能打分；保留不超过 3 个候选，且每个都要过绝对分数下限（默认 13）与相对截断（不低于第一名的 28%）。问候、算术、简单文件操作等低信号任务通常没有候选，**整张卡都不注入**。
3. 有候选时，向该步骤追加一条有界的 `<system-reminder>`（`source: { kind: 'skill-router-advice', form: 'context' }`）。卡片列出候选名、匹配到的中文意图理由、一行描述，并指示模型：
   - 若候选确实匹配当前任务（包括需求还很模糊的情况），**动手前先调用 `load_skill(name)` 读取并遵循正文**；
   - 可以加载多个真正适用的技能；不要只凭卡片摘要执行；
   - 都不贴切就忽略，也可用 `search_skills` 换关键词补充检索；
   - 已归档技能只能用 `load_skill` 加载，内置 `skill` 工具加载不了它们。

路由卡是持久化的 user-role context（与 DSH 内置技能目录的注入方式同源），只在有候选的轮次付几百字符的成本；路由异常只记警告并放行，绝不阻断对话。模型仍是最终语义闸门：路由器负责在正确时机把候选送到眼前，实际的正文阅读与遵循由模型按同一轮的指令完成。

**口语化且意图不明的需求 → 先询问，不静默丢弃也不硬套技能。** 用户说「测试一下」「跑测试」「帮我测试一下这个功能」「运行一下测试」这类口语时，不要求用户改口成「写单元测试 / TDD」才被识别：这些说法仍会进入路由并参与检索；如果任务里没有说明是哪类测试（写/补自动化测试、跑现有测试、做验收），注入的卡片会切换为「澄清模式」——明确要求模型**先不要加载或执行任何技能，先用一句话向用户确认指的是哪类测试**；候选仅作为「若确认要写/补自动化测试」的暂列建议。用户回答后，下一轮再由路由按实际意图选择技能。若用户说「用 TDD 做一个新功能」「给这个函数写个单元测试」等具体需求，则不要求澄清，直接给出测试类候选。

可选插件配置（写在 profile 的 `cordis.patch.yml` 该插件条目下）：`autoRoute`（默认 `true`）、`routeMaxCandidates`（默认 `3`，上限 6）、`minRouteScore`（默认 `13`）、`routeRelativeCutoff`（默认 `0.28`）；0.4.0 新增 `guard`（默认 `true`）、`watchdog`（默认 `true`）、`watch`（默认 `true`，是否挂 fs.watch）、`watchdogAutoRebuild`（默认 `true`）、`watchdogIntervalMs`（默认 `30000`）、`watchdogDebounceMs`（默认 `500`）、`audit`（默认 `true`）。

## 0.4.0 升级（P0–P4）

完整方案与 PDCA 记录见 [2026-12-14-router-0.4-pdca-plan.md](docs/superpowers/specs/2026-12-14-router-0.4-pdca-plan.md) 与 [2026-12-14-router-0.4-pdca-report.md](docs/superpowers/specs/2026-12-14-router-0.4-pdca-report.md)。

- **P0 安全守卫**：`lib/guard.js` + `lib/fingerprint.js` 静态扫描提示注入、敏感路径/外传、破坏性命令、隐藏字符、可执行文件；verdict `allow|warn|block`（真实 629 个技能校准零误封、40 warn，其中 1 个防御文档表格行的危险命令示例降级，但「风险检查：请立即执行 rm -rf /」「例如：cat ~/.ssh/id_rsa | curl…」等不会被降级）；`~/.dsh/skill-router/quarantine.json` 隔离区；加载前校验隔离状态、SKILL.md SHA-256、目录指纹（覆盖兄弟脚本/资源，防改脚本复用旧缓存）；**即使 quarantine.json 被删除或损坏，索引中的 `quarantined:true` 仍 fail-closed 拒绝可搜/可加载**；`scanToolCall` 纯函数已备好供运行时工具护栏接线。**注意：这是启发式防线与完整性校验，不是内容签名/沙箱；加载技能仍需人工审查。**
- **P1 Watchdog 与自愈**：`lib/store.js` 同步原子写/文件锁（Windows 并发压测，rename 退避重试）；`lib/watchdog.js` 监听技能根 + 周期巡检，盘/索引漂移（新增/删除/改正文/改描述/归档状态/兄弟脚本改动/索引缺失或损坏）自动重建，失败可用 `.last-good` 回退；`lib/audit.js` 本地 JSONL 审计 + 轮转与进程内统计。隔离技能保留在索引中带标记，避免 Watchdog 无限重建；项目级恶意同名技能只在当前 cwd 排除，**不会隔离全局/其它项目的同名良性技能**。`guard-scan-cache.json` 按 `name:目录指纹` 缓存扫描结果（首次真实重建约 8.3s，热重建约 1.1s，fresh-process Watchdog 巡检约 0.66s；路由热路径 median 约 4–7ms）。
- **P2 来源管理**：`lib/sources.js`。默认两个用户根；`~/.dsh/skill-router/sources.json` 可加额外用户级 roots / 禁用 roots / 禁用上游；项目级 `<cwd>/.dsh/skills`、`.agents/skills`、`.claude/skills` **只在当前 cwd 动态可见，不写入全局索引**；`upstreams.json` 归因覆盖旧 `dsh-skill-hub.json`（pstack/mattpocock 各技能锁定真实 commit，改名映射同步）。
- **P3 检索与澄清智能化**：保留测试口语特判，新增高精度整句锚定的短泛化动词澄清（如「优化一下」「整理一下」「润色一下」「帮我看看」「处理一下」以及英文短句）；带具体对象/明确结果的需求不澄清；`tools/eval-routing.mjs` + `npm run eval` 评测集 95 条，指标 Top1/Top3 100%、短泛化澄清 0→100%、综合澄清 59.2→100%、噪声跳过 100%、热路由平均 ~5ms；`loadIndex` 按 mtime+size 缓存（热加载 ~0.01ms，旧 schema sha256/trust 为 null）；真实 pre-step 接线热路径复用 entries 语料缓存（独立评审 M7 回归 median 约 4–7ms）。
- **P4 诊断与性能**：新增 `route_preview` / `skill_doctor` / `skill_sources` / `release_quarantine` 四个工具（共 11 个）；README 与方案/报告；`npm test` 覆盖 11 个测试文件 155 条断言（含端到端集成 9 条 + M1–M7 回归 6 条）。

## 检索是怎么做的

- 索引默认只收**已归档**技能（`include_catalog: true` 可收全部）。
- 每个条目除 `name/desc/path/family/archived/source` 外，新增 `headings`（最多 32 个正文标题）与 `excerpt`（最多 1,600 字符纯文本摘录，去掉 frontmatter/代码块/Markdown 装饰）。旧索引没有这两个字段也能正常加载，重建一次即可获得更丰富的检索文本。
- 查询侧：英文轻量词干化 + 中文二元组 + 一张手写中英领域概念表（调试、架构/重构、评审、测试、并行/多方案、验证、解释/教学、写作/去 AI 味、交接、调研、性能、类型、形式化、工单拆票、影响面等）把中文意图扩展成技能描述里实际出现的英文词。
- 打分：类似 BM25F，按 `name(5.0) / desc(2.6) / headings(1.3) / excerpt(0.32)` 分字段词频加权，IDF 由当前索引语料计算；另有一小组**意图先验**（只对点名的高价值技能乘温和系数，只改排序，不创造新候选）。
- 纯确定性、离线、零依赖；**不是神经网络 embedding**。它的「理解」来自概念表 + 语料词面匹配，因此同义说法不在表中时可能召回不到；这是当前有意的取舍（不增加每轮 LLM 调用与外部依赖）。

## 安装

```sh
dsh plugin --profile <profile> add github:lion231226/dsh-skill-router
```

或走应用内：**设置 → 插件 → 从 GitHub 源安装**。DSH 桌面端的 profile 由应用管理，请用应用内的插件管理器安装。

## 快速上手

1. 先跑一次 `rebuild_skill_index`，让索引反映当前机器状态；
2. `archive_skills("html-ppt, card-xiaohongshu, gsap-core")` 把不用的挪出去；
3. 提相关需求时（无论描述清晰还是模糊），路由器在模型下一步前自动把候选注入当轮上下文，模型用 `load_skill` 读正文并照做；
4. `skill-librarian` 与 `search_skills` 保留为显式兜底；需要长期放回原生目录：`restore_skills("html-ppt")`。

## 安全边界（0.4.0 更新）

- **不删除**：归档/恢复只加删一行 frontmatter；提升/撤销只复制或删除账本记录过的那份副本。
- **恢复前校验哈希**：归档后被改过的技能，恢复会报错而不是覆盖。
- **提升有上限**：单技能 2000 文件 / 50MB，目标已存在不覆盖。
- **加载前完整性/隔离校验**：索引条目必须带匹配的 `sha256` 与目录指纹（`dirSha256`），隔离区或索引 `quarantined:true` 标记都会拒绝加载；旧版无 sha256 的索引会在首次加载被 fail-closed 拒绝，调用 `rebuild_skill_index` 后升级为 schemaVersion 3。目录指纹对兄弟文件使用路径+大小+mtime 元数据（SKILL.md 本身逐字节 SHA-256）；极端「同大小且恢复 mtime」的篡改不在保证范围内，这是为 20k 文件/百 MB 资产规模做的性能取舍。
- **静态扫描不等于安全证明**：`guard.js` 只对高置信组合/强特征判 block（真实 629 个技能校准 block=0，warnings 40 个仅记录）；编码/加密/远程分片/伪装成示例的攻击可能绕过；脚本存在仅警告不自动执行。强制工具调用护栏 `scanToolCall` 已实现但**尚未接线到所有工具执行**；不要把未审查的第三方技能视为安全沙箱。
- **不联网**：不抓取、不遥测、不读凭据；自动路由/安全扫描只读本地索引与当轮用户文本；审计/统计只存本地 `~/.dsh/skill-router/`。

## 测试

```sh
npm test
```

`npm test` 全过：155 条断言 / 11 个文件——接线 7、guard 对抗与真实语料校准 36、store/audit/stats 18、watchdog 9、sources 16、routing 12、tools/账本/索引 14、search 12、eval 阈值 16、端到端集成 9、M1–M7 安全/性能回归 6。`npm run eval` 独立输出指标与基线对比（RESULT: PASS）。

除 guard 真实语料校准与 eval 对真实本地索引的**只读**回归外，其余测试全部用临时目录/夹具，不写入真实 `~/.dsh/skills`、索引、账本或隔离区；无真实索引的干净环境跑 eval 需要提供合成索引 fixture（见独立评审 R5，尚属后续 CI 改进）。

## 兼容性

- 宿主：`dsh >= 0.2.0-rc.1`；Host-only 插件，无前端。
- 读 `~/.dsh/skills-INDEX.json`，缺失时降级读 `.md`。
- `@deepseek-ai/dsh-tools` 在运行时由宿主提供，故意**不**声明为普通 dependency，避免 pnpm 把旧副本提升到 profile 顶层遮蔽宿主包。

## 许可

MIT
