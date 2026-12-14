# Changelog

本文件按版本记录用户可见的变更；格式参考 Keep a Changelog。版本号遵循仓库 `package.json`。

## [0.5.0] — 2026-12-14

基线：0.4.0 的「静态守卫 + 自动路由」升级为运行时护栏、远程来源、反馈闭环、自包含 CI 与真实设置页。验证：`npm test` **244 条断言 / 17 个文件**全部通过；`npm run eval` 真实 517 索引 129 条评测 PASS；净临时 HOME + `DSH_SKILL_ROUTER_FIXTURE=1` 下 `npm test` / `npm run eval` 全过。详见 `docs/superpowers/specs/2026-12-14-router-0.5-pdca-report.md` 与同目录 `router-0.5-review.md`。

### Added

- **运行时工具护栏（优先 1）**：`lib/runtime-guard.js` 安装真实 DSH `tools/pre-execute` waterfall；`load_skill` 成功加载未信任（local/unknown）技能后，对凭据路径/外传/破坏性/下载执行工具调用返回 `ask`（无审批通道/无 agent 时宿主自动拒绝）或配置 `deny`；按会话隔离、`session/disposed`/dispose 清理、策略/审计/doctor 摘要。真实 hook 契约见 `docs/superpowers/specs/2026-12-14-runtime-guard-findings.md`。
- **自包含 CI 与发布纪律（优先 2）**：`tools/make-fixture.mjs` 动态读取最新评测集生成合成 HOME（`~/.dsh/skills` + `~/.dsh/skills-INDEX.json/.md` + fixture 标记），`test/ci.test.mjs` 覆盖夹具契约与净环境子进程；`.github/workflows/ci.yml` 在 Ubuntu/Windows + Node 24 上以合成 HOME 运行 hermetic 测试与评测；`test/eval.test.mjs`、`test/guard.test.mjs` 支持真实/合成/自动兜底三种模式并保留原有断言，新增 hermetic 断言；新增 `docs/CI.md` 与 `CHANGELOG.md`。
- **来源管理二阶段（优先 3）**：`sources.json` `remoteSources`；`sync_skill_sources` `plan`（安全暂存克隆 + diff + 静态扫描 + 清单/签名检查）、`apply`（必须匹配 `confirm_commit`、任何 block 拒绝且旧安装/备份不动、可选 Ed25519 清单签名校验、备份 + 原子切换 + `sources-state.json` + 审计 + 重建）、`rollback`（多级恢复）；托管根自动纳入来源根与 `ctx.skills.registerProvider` 运行时目录；`collectRuntimeSkills` 适配宿主运行时技能；设计见 `docs/superpowers/specs/2026-12-14-source-sync-design.md`。
- **检索反馈闭环与评测增强（优先 4）**：本地 `feedback.json` + `skill_feedback` 工具；每技能最近 20 条有界 ±0.15 boost，只重排已过门槛候选、不新增候选；`skill_doctor`/`route_preview`/UI 可显示。评测集 95 → 129 条（+8 多意图、+17 元对话噪声，旧 95 与旧阈值保留）：Top1/Top3 100%、多意图 8/8、元噪声 17/17、综合跳过 29/29、综合澄清 100%；元对话不再误触发 TDD/评审/翻译技能。评估文档 `2026-12-14-retrieval-feedback-eval.md`（本版不引入在线/本地模型依赖）。
- **技能路由设置页/健康面板（优先 5）**：`lib/ui-panel.js` 的 `GET /api/skill-router/health`、`POST /api/skill-router/release-quarantine`（`auth:'required'` + 同源 + 白名单 + confirm + 审计，复用 `releaseSkill → rebuildIndexInternal`）；`lib/client.js` lazy-CJS 注册 `settings.section`，显示版本/索引/漂移/隔离/来源/审计/反馈，可带理由确认释放并重新扫描；真实 DSH 窗口与真实 Chrome+React E2E 证据、截图见 `docs/UI.md`、`docs/screenshots/`。

### Changed

- `test/eval.test.mjs` 在真实索引存在且未强制 fixture 时仍默认评测真实索引；无真实索引或 `DSH_SKILL_ROUTER_FIXTURE=1` 时使用合成 fixture，并验证索引来源/标记/规模/技能文件边界。
- `test/guard.test.mjs` 真实语料校准时仍扫描真实技能根；真实技能根缺失或强制 fixture 时改为合成语料校准，断言全部 `allow`、`warn=0`、`block=0`，不再静默跳过。
- 可提交夹具 `test/fixtures/home` 由生成器确定性地产出，索引路径为 HOME 相对路径；修改 `tools/eval-routing.mjs` 评测集后需重新生成（`test/ci.test.mjs` 会检测漂移）。

### Fixed

- 设置页真实浏览器 E2E 发现并修复 3 个显示缺陷：隔离时间与 React 子元素拼接成 `[object Object]`；审计字段 `source=ui via=ui` 无间隔；统计网格 5+1 换行/错误态重试按钮占满整行。真实 DSH 窗口复验通过。
- 独立 verifier-05 在隔离快照 `b0b128b` 上审查与对抗测试的 Must-fix 及修复见 PDCA 报告「Check/Act」与评审报告（发布前回填）。
- Windows 与 Linux 均可复现净环境测试（环境变量 `DSH_SKILL_ROUTER_HOME` / `HOME` / `USERPROFILE` / `DSH_SKILL_ROUTER_FIXTURE`）。

## [0.4.0] — 2026-12-14

基线：从 0.3.0 的“自动路由 + 泛化澄清修复”升级为**带安全守卫的自动路由供应链**。发布验证：`npm test` 155 条断言 / 11 个测试文件全部通过；`npm run eval` 95 条评测 `RESULT: PASS`；独立 verifier 审查发现的 M1–M7 全部闭环并固化为回归测试。详见 `docs/superpowers/specs/2026-12-14-router-0.4-pdca-report.md` 与同目录 `router-0.4-review.md`。

### Added

- **P0 安全守卫**：`lib/guard.js` + `lib/fingerprint.js`。静态扫描提示注入、隐藏字符、凭据路径/外传、破坏性命令、恶意脚本/二进制；`block` 项自动隔离并记审计；`load_skill` 前校验隔离区、SKILL.md SHA-256 与整目录指纹（含兄弟文件），未验证/篡改/改名副本 fail-closed；`scanToolCall` 纯函数策略；`release_quarantine` 带理由释放并重建。
- **P1 自愈 Watchdog 与存储可靠性**：`lib/store.js`（原子写、文件锁、安全 JSON 读）、`lib/watchdog.js`（监听技能根变化、防抖、自动重建、漂移检测）、`lib/audit.js`（JSONL 审计与统计）；索引构建与账本写入改用原子写。
- **P2 来源管理**：`lib/sources.js` 用户/项目/自定义技能根与禁用根，多上游 `upstreams.json` 归因覆盖旧 sidecar，禁用上游时抑制残留归因；项目级技能提升/撤销与 `skill_sources` 诊断。
- **P3 检索澄清与评测**：`lib/search.js` 索引按 mtime+size 缓存、语料 WeakMap 复用；`lib/router.js` 口语测试特判之外的极短泛化动词/短语澄清（中英文、多动作识别、具体对象不误报）；`tools/eval-routing.mjs` 覆盖清晰/模糊/澄清正反例/噪声的评测与门禁；真实 pre-step 热路径从约 99ms 降至 median 4–7ms。
- **P4 诊断工具**：`route_preview`、`skill_doctor`、`skill_sources`（连同既有工具共 11 个）；`skill_doctor` 展示守卫/隔离/漂移/审计/路由统计。
- **文档与测试**：README 双语更新；新增集成、安全回归（M1–M7）、泛化澄清与评测门禁测试；方案、PDCA 报告与独立评审记录归档在 `docs/superpowers/specs/`。

### Changed

- 索引 `schemaVersion` 升至 3，写入 `sha256`、`dirSha256`、`dirFileCount`、`mtimeMs`、`size`、`trust`、`quarantined` 等字段；从 0.3.x 升级后需重建一次真实索引。
- 隔离技能保留在索引中并带 `quarantined: true`（避免 Watchdog 误判漂移），检索、路由与加载一律排除；删除/损坏 `quarantine.json` 时仍按索引标记 fail-closed。
- `package.json` 版本升至 `0.4.0`，`npm test` 汇总 11 个测试文件，新增 `npm run eval`。

### Security

- 修复独立评审 M1–M7：隔离标记 fail-closed、防御文档降级误判、兄弟脚本改动触发重扫与目录指纹拒绝、`..`/路径穿越技能名拒绝、项目同名恶意技能不误封全局、混合大小写隔离标记、pre-step 热路径性能回归。
- 真实环境只读校准：629 个真实技能扫描 `block=0`（`warn=40` 均为提示级，不阻断）；真实索引重建 517 条归档、0 无效、0 block。

## [0.3.0] 及更早

仓库此前未维护独立 CHANGELOG；0.3.0 引入自动任务路由、中英概念扩展 BM25 检索、归档/恢复/提升管理与口语测试澄清修复。详见 README 与 `docs/superpowers/specs/` 历史方案/报告。
