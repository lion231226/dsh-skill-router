# 自主技能路由设计（v0.3.0）

日期：2026-12-14　状态：已实现（用户选择方案 A）

## 背景

旧版 dsh-skill-router 只提供被动的 `search_skills` / `load_skill` 工具：模型必须先自己想起「有一个长尾索引可以查」。实测中文模糊需求大量零命中或误命中，且 DSH 内核对已归档技能既不展示在技能目录，也不允许内置 `skill` 工具加载。用户要求：安装并统一管理 pstack 与 mattpocock 两家技能，在清晰或模糊需求下由插件自动发现并路由到合适的技能。

## 决策

采用**方案 A：任务到达时自动检索 + 当轮注入候选路由卡**。

- 不直接预载技能正文（避免误载长正文、白占上下文）。
- 不把新技能留在原生目录（会每轮多付约 5,000 tokens 目录成本，也不经过路由器）。
- 所有新装技能统一归档进路由器索引；模型仍是最终语义闸门，按卡片指令用 `load_skill` 读取正文后遵循。

## 架构

1. **索引（lib/indexer.js）**：每个条目新增 `headings`（最多 32 个正文标题）与 `excerpt`（最多 1,600 字符纯文本）。旧索引兼容，缺失字段按空处理。
2. **检索（lib/search.js）**：英文轻量词干 + 中文二元组（去虚词）+ 手写中英领域概念表 + 少量意图先验；BM25F 字段权重 `name 5.0 / desc 2.6 / headings 1.3 / excerpt 0.32`，IDF 按当前语料计算。纯离线、确定性、零外部依赖。
3. **路由（lib/router.js）**：
   - `extractUserTask` 只取 `source.kind === 'user'` 或 `agent-message` 的 user-role 消息；跳过技能目录、旧路由卡、技能注入、子代理结算通知。
   - `cleanTaskText` 去掉代码块/URL，跳过显式 `/技能名` 手势。
   - `routeTask` 取 top 候选，须同时满足 `score >= minScore(13)` 与 `score >= top * 0.28`，最多 3 个；否则返回空。
   - `clarificationFor` 识别「口语化但没有说清哪类测试」的测试请求（如「测试一下」「跑测试」「帮我测试一下这个功能」「运行一下测试」）：不丢弃这些说法，也不直接押注 TDD，而是返回澄清问题。
   - `renderRoutingCard` 输出有界 `<system-reminder>`，含候选名、中文匹配理由、一行描述及使用规则；当 `clarification.needed` 为真时切换为澄清模式——要求模型先不要加载或执行任何技能，先用一句话问清用户指的是哪类测试，候选仅作条件性暂列建议；即便候选为空也会注入这张澄清卡。
4. **注入（index.js）**：在 `agent/pre-step` 监听器中先 `await next()`，仅在 `decision.kind === 'enter'` 时追加一条 `source: { kind: 'skill-router-advice', form: 'context' }` 的 user-role context；路由异常只记警告并放行。可通过配置 `autoRoute` / `routeMaxCandidates` / `minRouteScore` / `routeRelativeCutoff` 调整。
5. **加载（index.js `load_skill`）**：返回来源、资源目录及提示：若正文要求用内置 `skill` 工具加载其它已归档技能而失败，改用 `load_skill`。

## 技能安装

- pstack：`cursor/plugins` 的 `pstack/skills` 全部 60 个，装入 `~/.dsh/skills`。与既有 Matt 技能重名的 `tdd` / `teach` 改名 `pstack-tdd` / `pstack-teach`，并同步修正 pstack 内部引用。
- mattpocock：安装全部非 deprecated 40 个（官方发布 27 + in-progress 9 + misc 4），替换本机旧版 33 个、补装缺失 6 个。与既有中文 `research` 重名的上游 `research` 改名 `matt-research`，修正 `ask-matt` / `wayfinder` 中的引用；旧 `~/.agents/skills/research` 保持不动。
- 所有 100 个技能统一由 `archiveSkills` 加归档旗标并写入 `~/.dsh/skill-router/ledger.json`；来源与提交记录在 `~/.dsh/skill-router/upstreams.json`。旧目录、账本、索引备份在 `~/.dsh/skill-router/backups/`。

## 错误处理与边界

- 路由失败、索引为空、无达标候选 → 不注入，不阻断对话。
- `loadIndex` 容错旧格式 JSON，缺失时回退 Markdown 索引。
- 不联网、不删技能、不读取凭据；自动路由只读本地索引和当轮任务文本。

## 验收

- `npm test`：38 条断言全过（接线 7、路由 8、索引账本 13、检索回归 10）。回归用例确认口语「测试 / 测试一下 / 跑测试 / 运行一下测试 / 帮我测试一下这个功能」仍会进入路由并标记澄清，且路由卡明确要求先询问；具体测试需求「用 TDD 做功能 / 给函数写单元测试 / 补回归测试」则直接命中测试类技能、不要求澄清。
- 真实 624 个有效技能 / 517 个已归档 / 517 条索引，零缺失、零陈旧、100 个新装技能全在索引中。
- 实机：`search_skills("代码太绕想重构")` 新排序生效；子代理探针在上下文中观察到注入的路由卡与正确候选。
