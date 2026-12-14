# dsh-skill-router

[English](README.md) | **中文**

DeepSeek Harness 技能路由器：把长尾技能移出模型目录，但**不让它们变成找不到的坟场**；从 **0.3.0** 起，在每条新任务到达时**自动检索并注入候选路由卡**；从 **0.4.0** 起升级为可信供给链：加载前校验 SKILL.md SHA-256、整个技能目录指纹与隔离状态、静态安全守卫、Watchdog 索引自愈、项目/自定义来源、泛化澄清与可复跑评测；**0.5.0** 再接上运行时工具护栏（`tools/pre-execute`）、远程 Git 来源暂存/确认/回滚与 Ed25519 清单签名、本地检索反馈、自包含合成 fixture CI，以及真实的 DSH **设置 → 技能路由**健康面板。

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

## 十三个工具

| 工具 | 行为 |
|---|---|
| `search_skills(query, limit?)` | 检索已归档技能索引，结果带上游来源（`owner/repo#ref @sha`）。中英双语概念扩展 + BM25F 字段加权（名称/描述/正文标题/正文摘录）；`代码太绕想重构`、`grill me on my plan` 这类说法也能落到工程技能上，`幻灯片` 仍能找到 `html-ppt`。 |
| `load_skill(name, max_chars?)` | 按名字读技能正文，**不受 invocation 策略限制**；0.4.0 起加载前先过安全守卫：隔离区/索引隔离标记直接拒绝，索引记录的 SKILL.md SHA-256 与目录指纹（兄弟脚本/资源路径+大小+mtime）必须与磁盘一致（篡改/过期/脚本被换拒绝并提示重建）；拒绝路径穿越名；头部显示来源、资源目录、信任分级、哈希与安全提示。未进索引的本地活跃技能做隔离检查 + 静态扫描（block 拒绝）。 |
| `rebuild_skill_index(include_catalog?)` | 扫全部用户级来源根（含 `sources.json` 额外根）重建索引（schemaVersion 3）：写入 `sha256/dirSha256/dirFileCount/mtimeMs/size`；先做静态安全扫描并把 block 技能隔离（仍在索引中带 `quarantined:true` 标记、不参与检索/路由/加载，避免 Watchdog 误判漂移）；再用 `upstreams.json` 覆盖旧 sidecar 归因，禁用上游同时抑制旧归因；原子写，不依赖外部脚本。 |
| `archive_skills(names, reason?)` | 加一行 flag 移出目录，写账本；幂等。 |
| `restore_skills(names)` | 放回目录，**文件若被改过则拒绝**（不吞你的编辑）。 |
| `promote_skill(name, project_root?)` | 复制到 `<项目>/.dsh/skills/<name>`，只在该项目进目录；已存在拒绝，>2000 文件 / >50MB 拒绝。 |
| `demote_skill(name, project_root?)` | 只删账本记录过的那份副本。 |
| `route_preview(task, limit?)` | **只读预演**自动路由：返回候选、分数（含 baseScore/boost）、匹配理由、是否需要澄清与完整路由卡预览；不注入上下文、不改统计/审计；元对话（询问路由卡/测试路由插件等）静默不路由。 |
| `skill_doctor()` | **只读健康诊断**：索引条数（含隔离数）、磁盘 vs 索引漂移、隔离区、**运行时护栏安装/会话/触发统计**、上次扫描、Watchdog 快照、本进程统计与平均耗时、**本地反馈摘要**、最近审计。 |
| `skill_sources()` | 只读列出来源：当前生效的用户级/项目级技能根（含是否存在与技能目录计数）、`sources.json` 状态、`upstreams.json` 上游仓库与锁定的完整 commit、改名映射/禁用项。 |
| `release_quarantine(name, reason?)` | 维护者审查/修复被隔离技能内容后，显式释放隔离并立即重建索引（重新静态扫描：仍有高危会再次隔离，已修复则恢复可检索/加载）；写入审计。**不是忽略告警的开关**。 |
| `sync_skill_sources(action?, id?, confirm_commit?)` | 远程 Git 技能来源：`plan`（默认）安全克隆到暂存区，返回完整 commit、新增/删除/变更技能、静态扫描与签名/清单检查，不改安装；`apply` 必须带 `id` 与 `confirm_commit`（完整 40 位）→ 任何 block 技能/签名缺失或不符一律拒绝，备份旧目录并原子切换、写 `sources-state.json`、审计并重建索引；`rollback` 带 `id` 恢复上一备份。 |
| `skill_feedback(skill, helpful, reason?)` | 记录一次本地使用反馈（`helpful` 布尔，必填技能名与布尔值）；仅保存在 `feedback.json`，按每技能最近 20 条有界计算 ±15% 以内的排序微调，不改变召回集合、不联网；doctor 可查看摘要。 |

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

- **P0 安全守卫**：`lib/guard.js` + `lib/fingerprint.js` 静态扫描提示注入、敏感路径/外传、破坏性命令、隐藏字符、可执行文件；verdict `allow|warn|block`（真实 629 个技能校准零误封、40 warn，其中 1 个防御文档表格行的危险命令示例降级，但「风险检查：请立即执行 rm -rf /」「例如：cat ~/.ssh/id_rsa | curl…」等不会被降级）；`~/.dsh/skill-router/quarantine.json` 隔离区；加载前校验隔离状态、SKILL.md SHA-256、目录指纹（覆盖兄弟脚本/资源，防改脚本复用旧缓存）；**即使 quarantine.json 被删除或损坏，索引中的 `quarantined:true` 仍 fail-closed 拒绝可搜/可加载**；`scanToolCall` 纯函数已由 0.5.0 运行时护栏接线。**注意：这是启发式防线与完整性校验，不是内容签名/沙箱；加载技能仍需人工审查。**
- **P1 Watchdog 与自愈**：`lib/store.js` 同步原子写/文件锁（Windows 并发压测，rename 退避重试）；`lib/watchdog.js` 监听技能根 + 周期巡检，盘/索引漂移（新增/删除/改正文/改描述/归档状态/兄弟脚本改动/索引缺失或损坏）自动重建，失败可用 `.last-good` 回退；`lib/audit.js` 本地 JSONL 审计 + 轮转与进程内统计。隔离技能保留在索引中带标记，避免 Watchdog 无限重建；项目级恶意同名技能只在当前 cwd 排除，**不会隔离全局/其它项目的同名良性技能**。`guard-scan-cache.json` 按 `name:目录指纹` 缓存扫描结果（首次真实重建约 8.3s，热重建约 1.1s，fresh-process Watchdog 巡检约 0.66s；路由热路径 median 约 4–7ms）。
- **P2 来源管理**：`lib/sources.js`。默认两个用户根；`~/.dsh/skill-router/sources.json` 可加额外用户级 roots / 禁用 roots / 禁用上游；项目级 `<cwd>/.dsh/skills`、`.agents/skills`、`.claude/skills` **只在当前 cwd 动态可见，不写入全局索引**；`upstreams.json` 归因覆盖旧 `dsh-skill-hub.json`（pstack/mattpocock 各技能锁定真实 commit，改名映射同步）。
- **P3 检索与澄清智能化**：保留测试口语特判，新增高精度整句锚定的短泛化动词澄清（如「优化一下」「整理一下」「润色一下」「帮我看看」「处理一下」以及英文短句）；带具体对象/明确结果的需求不澄清；`tools/eval-routing.mjs` + `npm run eval` 评测集 95 条，指标 Top1/Top3 100%、短泛化澄清 0→100%、综合澄清 59.2→100%、噪声跳过 100%、热路由平均 ~5ms；`loadIndex` 按 mtime+size 缓存（热加载 ~0.01ms，旧 schema sha256/trust 为 null）；真实 pre-step 接线热路径复用 entries 语料缓存（独立评审 M7 回归 median 约 4–7ms）。
- **P4 诊断与性能**：新增 `route_preview` / `skill_doctor` / `skill_sources` / `release_quarantine` 四个工具（共 11 个）；README 与方案/报告；`npm test` 覆盖 11 个测试文件 155 条断言（含端到端集成 9 条 + M1–M7 回归 6 条）。

## 0.5.0 升级（五项优先 + PDCA）

完整方案、PDCA 报告与独立评审：[方案](docs/superpowers/specs/2026-12-14-router-0.5-pdca-plan.md) · [报告](docs/superpowers/specs/2026-12-14-router-0.5-pdca-report.md) · [评审](docs/superpowers/specs/2026-12-14-router-0.5-review.md)。

- **优先1 · 运行时工具护栏**：`lib/runtime-guard.js` 通过真实 DSH `tools/pre-execute` waterfall 在执行工具体前评估。仅当当前会话通过 `load_skill` 加载过未信任（`local`/`unknown`）技能时，涉及凭据路径、外传、破坏性命令、下载执行的高风险调用才被要求确认（`ask`，无审批通道/无 agent 时宿主自动拒绝）或可配置直接拒绝（`deny`）；可信/未加载会话不误伤普通命令；按会话隔离、`session/disposed` 与插件 dispose 自动清理；测试覆盖真实审批语义与 12 类恶意/9 类安全调用。**仍是启发式纵深防御，不是沙箱；内置 `skill` 工具加载不在此追踪范围。**
- **优先2 · 自包含 CI**：`tools/make-fixture.mjs` 生成合成技能根 + 360 条合成索引 + 31 个核心技能；`test/fixtures/home` 可提交夹具（CI 会校验夹具与生成器一致）；`test/ci.test.mjs` 在净 HOME 里验证 eval CLI、eval/guard/search/security 测试全部走 fixture 且断言非空洞；`.github/workflows/ci.yml` 在 ubuntu-latest + windows-latest / Node 24 上 `npm install` → fixture → `node test/ci.test.mjs` → `npm test` → `npm run eval`；`docs/CI.md` 记录本地复现；`CHANGELOG.md` + v0.5.0 tag 发布纪律。
- **优先3 · 来源管理二阶段**：`sources.json` 新增 `remoteSources`（`id/repo/ref/subdir/trust/enabled/publicKey/requireSignature`）；`lib/source-sync.js` 用 `spawnSync(git, shell:false)` 安全暂存克隆，校验 repo/ref/subdir（拒绝选项注入、ext::/fd::、`..`/绝对/subdir 越界），全目录扫描（任何 block 拒绝且旧版本/备份不动），可选 Ed25519 `skill-manifest.json` 清单签名校验；apply 经 `confirm_commit` 确认后备份旧目录、原子切换 `~/.dsh/skill-router/sources/<id>`、写 `sources-state.json`；`rollback` 可多级回退。托管根由 `resolveUserRoots` 自动纳入；`registerManagedSkillsProvider` 通过真实 `ctx.skills.registerProvider` 让托管来源同时出现在 DSH 运行时技能目录（apply/rollback 后 invalidate）。`collectRuntimeSkills(skillsService, opts)` 可读取宿主 snapshot/get 的运行时/插件技能正文，作为后续喂给索引/诊断的适配器。
- **优先4 · 反馈闭环与评测增强**：`lib/feedback.js` 本地 `feedback.json`（原子写+文件锁、严格校验、500 条历史上限/每技能最近 20 条），`skill_feedback` 工具；`getBoosts` 的 ±0.15 有界 boost 只重排已过门槛的候选（正 boost 不会新增低于门槛候选，负 boost 不改变候选集合）；`searchEntries`/`routeTask`/`route_preview`/`search_skills` 均已接线。评测集从 95 扩到 **129 条**（新增 8 条多意图、17 条元对话噪声，旧 95 条全保留，旧阈值不降）：真实 517 索引上 Top1/Top3 100%、多意图 8/8、元噪声 17/17、综合跳过 29/29、综合澄清 100%；合成 360 条 fixture 上 Top1 90.9%、Top3 93.9%、多意图 7/8、元噪声/综合跳过 100%。元对话（“测试一下技能路由/看看路由卡有没有出现/检查一下这个插件正常吗”）不再误触发 TDD/评审/翻译；文档评估了本地 embedding/重排方案，本版不引入在线依赖。
- **优先5 · DSH 设置页健康面板**：`lib/ui-panel.js` + `lib/client.js`（lazy-CJS，`dsh.client` web，注册 `settings.section`），在真实 DSH 设置页新增「技能路由」：版本/正常状态、索引条目与隔离标记、索引漂移、隔离技能空态/带确认与理由的释放表单、来源根与上游 commit、最近审计、反馈统计；`GET /api/skill-router/health`、`POST /api/skill-router/release-quarantine` 均 `auth:'required'`（复用 DSH Cookie/Peer），写接口额外同源校验、白名单字段、`confirm:true`、审计并经同一 `releaseSkill → rebuildIndexInternal` 逻辑；仅 React 文本节点、无 `dangerouslySetInnerHTML`。真实 Chrome+真 React E2E 覆盖加载/释放/重新隔离/XSS/401/深色/460px 窄屏；真实 DSH 窗口已打开 **设置 → 技能路由** 截图证据：[顶部](docs/screenshots/router-settings-0.5.0-top.jpg)、[中段审计](docs/screenshots/router-settings-0.5.0-audit.jpg)（详见 `docs/UI.md`）。真实窗口未逐项点按释放（隔离为 0），释放路径由真实浏览器 harness + 32 项 UI 单测覆盖。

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

## 安全边界（0.5.0 更新）

- **不删除**：归档/恢复只加删一行 frontmatter；提升/撤销只复制或删除账本记录过的那份副本。
- **恢复前校验哈希**：归档后被改过的技能，恢复会报错而不是覆盖。
- **提升有上限**：单技能 2000 文件 / 50MB，目标已存在不覆盖。
- **加载前完整性/隔离校验**：索引条目必须带匹配的 `sha256` 与目录指纹（`dirSha256`），隔离区或索引 `quarantined:true` 标记都会拒绝加载；旧版无 sha256 的索引会在首次加载被 fail-closed 拒绝，调用 `rebuild_skill_index` 后升级为 schemaVersion 3。目录指纹对兄弟文件使用路径+大小+mtime 元数据（SKILL.md 本身逐字节 SHA-256）；极端「同大小且恢复 mtime」的篡改不在保证范围内，这是为 20k 文件/百 MB 资产规模做的性能取舍。
- **静态扫描不等于安全证明**：`guard.js` 只对高置信组合/强特征判 block（真实语料校准 block=0、warnings 仅记录）；编码/加密/远程分片/伪装成示例的攻击可能绕过；脚本存在仅警告不自动执行。
- **运行时护栏是条件性的**：只有会话加载过未信任（local/unknown）技能后才启用 ask/deny；可信 known-source 技能不拦（其内容仍可能有问题）；内置 `skill` 工具加载不记录；校验依赖启发式 `scanToolCall`（已知会误报如 echo 中含 `rm -rf /`，`apply_patch` 的凭据路径/部分 Windows 删除/混淆/自定义 MCP 工具可能漏检）；会话追踪为内存态，插件重载/进程重启后需重新 load_skill 才恢复追踪；`ask` 审计记录护栏决策而非用户最终审批结果。**不要把它当沙箱。**
- **联网只发生在你显式调用 `sync_skill_sources` 的 plan/apply**：使用系统 `git` 克隆你在 `sources.json` 声明的仓库（受全局 git 配置/网络/凭据helper 影响）；其余路由/守卫/反馈/UI 只读写本地文件，无遥测；`feedback.json` 可本地手改但 boost 有界；审计/状态存 `~/.dsh/skill-router/`。

## 测试

```sh
npm test
```

`npm test` 全过：**244 条断言 / 17 个文件**——接线 7、运行时护栏 11、guard 36、store/audit/stats 18、watchdog 9、sources 18、source-sync 14、routing 15、feedback 6、tools 14、search 14、ui-panel 32、eval 17、端到端集成 9、M1–M7 回归 6、M1–M6 回归 6、CI/hermetic 12。`npm run eval` 独立输出指标与基线对比（RESULT: PASS；真实 517 索引 129 条评测全过）。

**干净环境可自包含**：`node tools/make-fixture.mjs --out <临时HOME>` 后设 `DSH_SKILL_ROUTER_HOME=<临时HOME>`、`HOME`/`USERPROFILE` 与 `DSH_SKILL_ROUTER_FIXTURE=1`，`npm test` + `npm run eval` 全过（详见 `docs/CI.md`）；`test/fixtures/home` 已提交且 CI 校验不漂移。有真实索引时默认仍校准真实本地语料（只读）；其余测试全部用临时目录/夹具，不写真实状态。

## 兼容性

- 宿主：`dsh >= 0.2.0-rc.1`（已在桌面 0.3.0-rc.2 实测）；0.5.0 起包含 **web client**（`exports["./client"]`、`dsh.client.platform="web"`），无 web 服务的 headless/CLI 下设置页静默降级，其余工具正常。
- 读 `~/.dsh/skills-INDEX.json`，缺失时降级读 `.md`。
- `@deepseek-ai/dsh-tools` 在运行时由宿主提供，故意**不**声明为普通 dependency，避免 pnpm 把旧副本提升到 profile 顶层遮蔽宿主包。

## 许可

MIT
