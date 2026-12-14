# 检索反馈闭环与评测增强（0.5.0 优先 4）

- 日期：2026-12-14
- 负责：retrieval-feedback-engineer（task-8）
- 涉及文件：`lib/feedback.js`（新）、`lib/search.js`、`lib/router.js`、`tools/eval-routing.mjs`、`test/feedback.test.mjs`（新）、`test/search.test.mjs`、`test/routing.test.mjs`、本文件
- 未改动：`index.js`、`package.json`、`README*`、`test/eval.test.mjs`、`test/guard.test.mjs`（由 Lead / CI engineer 负责）；不 commit / push

## 1. 结论

本版交付「本地反馈 → 有界、温和、可解释的排序 boost」+「扩展评测集（中文口语、多意图、元对话噪声）」+「元噪声静默跳过」。检索底座仍是零依赖、确定性的 **中文概念扩展 + BM25F**；本版不引入在线/离线模型。文末给出本地 embedding / 重排可选增强的方案评估与预留接口。

在 517 条真实索引上：旧 95 条评测集全部 100%；扩展后 129 条评测集实测全部达标（Top1 33/33、Top3 33/33、双意图覆盖 8/8、元对话噪声跳过 17/17、综合噪声跳过 29/29），`node tools/eval-routing.mjs` PASS。合成 fixture（360 条）上同一脚本也 PASS（Top1 90.9%、Top3 93.9%、双意图 87.5%、噪声/元对话 100%）。

## 2. 反馈模块 `lib/feedback.js`

### 2.1 存储位置与数据格式

- 默认路径：`~/.dsh/skill-router/feedback.json`，解析优先级 `opts.file` > `opts.home` > 环境变量 `DSH_SKILL_ROUTER_HOME` > `os.homedir()`。`feedbackFilePath(opts)` 可查询实际路径。
- 注意：`opts.home` 应在 `index.js` 接线时显式传入插件配置的 `home`（与 `index.js` 内 `home` 一致），这样测试/多 profile 不串写；纯 `searchEntries/routeTask` 不读任何文件。
- JSON 结构（schemaVersion 1）：

```json
{
  "version": 1,
  "updatedAt": "2026-12-14T15:30:00.000Z",
  "items": [
    { "skill": "diagnosing-bugs", "helpful": true, "reason": "定位到根因", "sessionId": "sess-1", "ts": "2026-12-14T15:30:00.000Z" }
  ]
}
```

- `reason` 可选，去控制字符、trim、最长 500 字符；`sessionId` 可选，去控制字符、trim、最长 128 字符；空值不落字段。
- 历史有界：默认最多 **500** 条（`MAX_HISTORY`），超出丢弃最旧；测试可通过 `opts.maxHistory`（1..5000）覆盖。`loadFeedback` 对既有文件同样过滤非法条目并按上界截断。
- 损坏 JSON / 文件缺失 / 结构异常 → `loadFeedback` 返回空文档，不抛异常。
- 原子写 + 文件锁：`recordFeedback` 在外层 `withFileLock('${file}.lock')` 内「读取 → 追加 → 截断 → `atomicWriteJson`」，失败不破坏旧文件；并发写串行化。

### 2.2 API

| 导出 | 说明 |
|---|---|
| `recordFeedback({skill, helpful, reason?, sessionId?}, opts?)` | 校验后追加一条反馈并原子落盘。返回 `{ ok:true, entry, boost, skill:{skill,total,helpful,notHelpful,helpfulRate,boost,lastAt}, total, path }`。非法输入抛 `TypeError/RangeError` 且不创建/改写文件。 |
| `loadFeedback(opts?)` | 返回 `{ version:1, updatedAt:string|null, items:[{skill,helpful,reason?,sessionId?,ts}] }`；容错不抛。 |
| `getBoosts(opts?)` | 返回 `Map<小写技能名, 有符号 boost>`（只含非零项，键统一小写，便于大小写不敏感匹配）。 |
| `feedbackSummary(opts?)` | 纯 JSON 摘要（见下），供 doctor / 设置页 / 审计展示。 |
| `resetFeedback(opts?)` | 测试/显式重置用：锁内删除文件，返回 `{ ok:true, path, removed:boolean }`；不存在视为成功（`removed:false`）。 |
| `feedbackFilePath(opts?)` / `validateSkillName(raw)` | 路径解析 / 技能名校验。 |
| 常量 | `FEEDBACK_VERSION=1`、`MAX_HISTORY=500`、`PER_SKILL_WINDOW=20`、`BOOST_STEP=0.05`、`MAX_ABS_BOOST=0.15`、`MAX_REASON_CHARS=500`、`MAX_SESSION_ID_CHARS=128`、`SKILL_NAME_RE`。 |

`feedbackSummary(opts?)` 返回形状：

```json
{
  "version": 1,
  "path": ".../feedback.json",
  "updatedAt": "2026-12-14T15:30:00.000Z",
  "total": 5, "helpful": 4, "notHelpful": 1, "helpfulRate": 0.8,
  "boostedSkills": 2,
  "skills": [
    { "skill": "diagnosing-bugs", "total": 4, "helpful": 3, "notHelpful": 1, "helpfulRate": 0.75, "boost": 0.1, "lastAt": "..." }
  ],
  "recent": [ { "skill": "prd", "helpful": true, "ts": "..." } ]
}
```

- `total=0` 时 `helpfulRate=0`、`updatedAt=null`、`skills/recent=[]`；`recent` 默认最近 10 条、最新在前；`skills` 按 total 降序、技能名次序。

### 2.3 校验

- `skill`：必须是字符串；trim 后非空、不含 `..`、匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（单段目录名风格，拒绝路径分隔符、空白、控制字符、绝对路径、隐藏名）。大小写保留写入，但统计/boost 以 lowercase 归并。
- `helpful`：必须是严格布尔值 `true/false`；`"true"`、`1`、`undefined` 等一律 `TypeError`。
- `reason`/`sessionId`：提供时必须是字符串（`null`/`undefined` 视为未提供）；其余类型 `TypeError`。

### 2.4 boost 规则（有界、温和、可解释）

对每个技能，只取其**最近 `PER_SKILL_WINDOW=20` 条**反馈：

```
net   = (#helpful) - (#notHelpful)        // 最近 20 条内
boost = clamp(net * 0.05, -0.15, +0.15)   // 四舍五入到 4 位小数
score' = round2(baseScore * (1 + boost))  // 乘性：最多 ×1.15 / ×0.85
```

- helpful → 正分（每条 +0.05），not-helpful → 负分（每条 -0.05），相互抵消；净分为 0 不进入 `getBoosts` 表（等效无 boost）。
- clamp 上限 ±0.15：10 条 helpful 封顶 +0.15；20 条 not-helpful 封底 -0.15；不会把分数变成 0 或负数。
- 只看最近 20 条、且只保留最近 500 条历史：防止旧反馈/单次刷分长期绑架排序。
- 负反馈是温和降权，不是封禁/隐藏技能；"明显相关"的高分候选不会被误杀（由单测固定）。

## 3. 检索与路由接入

### 3.1 `lib/search.js`

- `searchEntries(entries, query, limit=8, boostsOrOptions?)`：**前 3 参数旧调用完全兼容**。第 4 参数可以是：
  - `Map<技能名, number>`、普通对象 `{ 'skill-name': 0.1 }`，或选项对象 `{ boosts }`（预留后续扩展字段的位置，未知字段忽略）。
- boost 只作用于已有词面候选（`score > 0`）的最终分数，**只重排不新增**；零匹配技能即使获得 +0.15 也不会出现；`normalizeBoosts` 对非有限数字忽略、对越界系数 clamp 到 ±`MAX_BOOST`（0.15，与 feedback 的 `MAX_ABS_BOOST` 对齐，防止调用方传 999 破坏排序）。
- 命中非零 boost 的候选额外带 `baseScore`（boost 前分数）与 `boost`（生效系数）字段便于解释；未命中 boost 的候选对象形态不变（旧断言/旧调用输出完全一致）。
- 导出 `MAX_BOOST`、`normalizeBoosts(boosts)`、`applyScoreBoosts(hits, boosts)` 供路由与测试复用。
- 无 boost / 空 boosts 时走原路径，结果与原 0.4.0 一致（单测验证 `deepEqual`）。

### 3.2 `lib/router.js`

- `routeTask(entries, task, options)` 新增 `options.boosts`（Map/对象，语义同上）：
  1. 先用**未加 boost 的基础分**检索并判定门槛：`top >= minScore`、`floor = max(minScore, top * relativeCutoff)`，得到 `eligible` 集合；
  2. 只对 `eligible` 调 `applyScoreBoosts` 做温和重排；
  3. 按重排后的分数 `slice(0, max)` 截断（max 仍 clamp 1..6）。
- 因此：
  - 正 boost **不会**让基础分低于 `minScore` 或相对门槛的候选凭空进入路由卡；
  - 负 boost 不会改变候选集合成员（阈值/截断前的 eligible 不变），不会让整张卡因负反馈被清空；仅可能改变同卡内排序及展示分数；
  - 无 `options.boosts` 时与旧实现输出一致。
- 新增 `isRouterMetaTask(task)`（导出供测试）与 `cleanTaskText` / `clarificationFor` 接线：
  - 命中「关于路由插件自身的元对话/状态检查」时，`cleanTaskText` 返回空串（`routeTask` → `[]` 不注入），`clarificationFor` 返回 `null`（不要求澄清），避免「测试一下技能路由」被泛化测试澄清规则拦截或误配到 TDD。
  - 高精度规则：必须同时出现路由相关词（路由卡/路由提示/路由注入/自动路由/技能路由/路由插件/skill-router/dsh-skill-router）与观察/状态/测试词（看看/检查/测试/日志/状态/正常/有没有/出现/出来/弹出/注入/触发/加载/关掉/为什么/是什么…），或「插件」+状态词+观察/疑问词；**带明确开发/编写意图**（写/编写/补写/开发/实现/重构/优化/设计/改造/升级/新增/添加/修复）的句子不算元对话，仍正常检索。
  - 回归用例覆盖：17 条元噪声全部跳过；"帮我开发一个 DSH 插件 / 给这个插件写个测试 / 帮我给技能路由写个单元测试 / 优化一下技能路由的召回效果" 不误判。

### 3.3 Lead 接线建议（`index.js` 不在本任务写域）

- `skill_feedback` 工具：调 `recordFeedback(args, { home })` 返回文本摘要；错误输入转成工具可读提示。
- 路由热路径：可每轮（或带短 TTL 缓存）`const boosts = getBoosts({ home })` 传入 `routeTask(entries, task, { ...routeOptions, boosts })`；也可按需跳过空反馈（`getBoosts` 返回空 Map 时行为与旧版一致）。
- `search_skills` / `route_preview`：可传 `getBoosts({ home })` 使手动检索预览与自动路由一致；`route_preview` 可展示 `baseScore/boost`。
- `skill_doctor`：追加 `feedbackSummary({ home })` 的 `total/helpful/notHelpful/helpfulRate/boostedSkills` 与 top skills 摘要。

## 4. 评测集扩展（`tools/eval-routing.mjs`）

### 4.1 数据集变化（95 → 129 条）

- 旧 95 条（clear 24、vague 10、clarify.test 5、clarify.generic 20、noClarify.test 8、noClarify.genericWithObject 16… 合计 95，含 12 noise）**原样保留**，未删任何正反例。
- `clear` 从 24 → 33：新增 9 条中文口语/省略表达（如「这破 bug 查半天了，到底为啥崩的…」「把大白话润色得自然点，别一股 AI 味儿」「帮我给这个函数补几个单测，用 vitest 跑起来」等），`expect` 仍是技能名数组且全部复用既有候选池，便于合成 fixture 复用。
- 新增 `multiIntent` 8 条：`{ query, expect:[两个代表技能名] }`，要求 `routeTask` Top3 至少命中 2 个不同期望技能（同一意图的同义技能不算两个，expect 只放各意图一个代表）。
- 新增 `metaNoise` 17 条：关于路由/插件自身的元对话（看看路由卡有没有出现、测试一下技能路由、检查一下这个插件正常吗、路由卡出来了吗、把技能路由关掉、skill router 现在正常吗、dsh-skill-router 是什么插件…），要求 `routeTask` 跳过且 `clarificationFor` 不要求澄清。
- 现有 `vague` / `clarify` / `noClarify` / `noise` 不改。
- 导出兼容：`EVAL_DATASET`、`THRESHOLDS`、`BASELINE_0_3_0` 保留；新增 `BASELINE_0_4_0`（旧 95 条、改动前实测：全部比率 100%，coldLoad 20.32ms / hotLoad 0.021ms / coldRoute 154.77ms / hotRouteAvg 7.958ms）；`result.version='0.5.0'`、`result.baseline=BASELINE_0_4_0`、`result.baseline_0_3_0=BASELINE_0_3_0`、`result.dataset={id,size,legacySize,groups}`；`details` 新增 `multiIntent`、`metaNoise`。
- 指标：保留 `top1Rate/top3Rate/vagueHitRate/testClarifyRate/genericClarifyRate/clarifyRecall/noClarifyAccuracy/skipAccuracy/clarifyAccuracy`；新增 `multiIntentCount/multiIntentCoveredCount/multiIntentRate`、`metaNoiseCount/metaNoiseSkippedCount/metaSkipAccuracy`、`skipCount/skipPassCount` 与 `legacyNoiseSkipAccuracy`。**`skipAccuracy` 语义更新为噪声 `noise ∪ metaNoise` 的综合跳过率**（旧 `noise` 子集仍由 `legacyNoiseSkipAccuracy` 单独给出）；`noiseCount/noiseSkippedCount` 仍指旧 12 条子集。
- 阈值：既有阈值全部不降；新增 `multiIntentRate: 0.8`、`metaSkipAccuracy: 0.9`（留余量，非 100% 过拟合）。

### 4.2 实测结果（2026-12-14，本机 517 条真实索引）

| 指标 | 0.4.0（旧 95 条） | 0.5.0（扩展 129 条） | 阈值 |
|---|---:|---:|---:|
| 清晰需求 Top1 | 24/24 = 100% | 33/33 = 100% | ≥ 80% |
| 清晰需求 Top3 | 24/24 = 100% | 33/33 = 100% | ≥ 90% |
| 多意图双意图覆盖（Top3≥2 不同技能） | — | 8/8 = 100% | ≥ 80% |
| 模糊需求候选命中 | 10/10 = 100% | 10/10 = 100% | ≥ 80% |
| 口语测试澄清 | 5/5 = 100% | 5/5 = 100% | ≥ 90% |
| 短泛化动词澄清 | 20/20 = 100% | 20/20 = 100% | ≥ 85% |
| 澄清召回率 | 25/25 = 100% | 25/25 = 100% | ≥ 85% |
| 具体需求不澄清 | 24/24 = 100% | 24/24 = 100% | ≥ 90% |
| 综合澄清准确率 | 49/49 = 100% | 49/49 = 100% | ≥ 88% |
| 闲聊/无关噪声跳过（旧 noise 子集） | 12/12 = 100% | 12/12 = 100% | — |
| 元对话噪声跳过 | — | 17/17 = 100% | ≥ 90% |
| 综合跳过（noise ∪ metaNoise） | 12/12 = 100% | 29/29 = 100% | ≥ 90% |

- 耗时（同机多次实测，机器噪声下会在数毫秒间波动）：0.4.0 基线 hot routeAvg 7.958ms → 0.5.0 多次实测约 6.3–9.8ms（129 条查询含快速短路的元噪声，387 次采样），loaded index hotLoad ≈ 0.01ms；均远低于 50ms 阈值。注意：0.4.0 基线在旧 95 条上测得，0.5.0 在扩展 129 条上测得，样本量不同，只作方向对照。
- 合成 fixture（`node tools/make-fixture.mjs --out <tmp>` 生成的 360 条索引，`DSH_SKILL_ROUTER_HOME=<tmp>`）：同脚本 PASS，实测 Top1 30/33=90.9%、Top3 31/33=93.9%、多意图 7/8=87.5%、噪声/元对话 100%。fixture 结构比真实索引更易混淆，门禁阈值留余量故通过；真实索引仍是主质量基线。
- 元噪声修复过程：初始「测试一下技能路由」触发口语测试澄清并误命中 TDD 三件套，「检查一下这个插件正常吗」「看看技能路由的日志」等误命中评审/翻译/自动化技能；未削弱任何旧断言，通过 `isRouterMetaTask` 高精度过滤 + `cleanTaskText`/`clarificationFor` 接线解决，17 条全部静默跳过。

## 5. 本地 embedding / 重排可选增强评估（本版未启用）

> 以下延迟/内存为 517 条规模下的工程估算，未在本版实测（本版实测仅 BM25F：热路由约 6–10ms/次，冷路由首查约 124–155ms/次）。任何模型方案都必须保持纯本地、离线可用、可降级。

### 5.1 候选方案

| 方案 | 依赖/离线成本 | 数据结构与体积 | 查询/构建延迟（估算） | 适用性 |
|---|---|---|---|---|
| A. 纯 JS 字面增强：CJK 2–3 gram + 英文词干 hashing trick / 随机投影（无依赖） | 零依赖零下载 | 每技能 Float32 向量 256–512 dim（517×512×4B≈1.0MB）；可存 `embeddings.bin` 或纯内存 | 查询投影 <1–2ms；构建 <0.5s | 几乎不增加语义泛化，主要是字面归一化；当前 BM25F + 概念表已覆盖大半，收益有限 |
| B. 本地 ONNX 嵌入（如多语言 MiniLM / bge-small-zh 量化 int8，onnxruntime-node） | 新增原生依赖（多平台二进制，包体 +数十 MB）、模型 25–120MB 需随插件分发或离线下载（许可/完整性/版本锁定） | 384–512 dim Float32 向量，517 条约 0.8–1.0MB；`embeddings-vN.bin` + `meta.json` | 模型加载 0.3–2s（冷）；查询 10–40ms CPU；重建 517 条估算数秒；内存 RSS +150–400MB | 可改善同义改写/跨语言召回；但需新评测集验证，存在平台 ABI、包体与确定性风险 |
| C. 本地交叉编码器重排（top-5/10） | 同 B 的模型/运行时成本，模型更大 | 不需预存向量；每次查询对候选对打分 | top10 rerank 估算 50–200ms CPU（可能超 50ms 热路由预算） | 精度上限高，但热路径预算与离线成本压力最大，只适合 opt-in 慢模式 |
| D. 纯 JS LSA/SVD（离线构建词共现低秩投影） | 零依赖（自写 Jacobi/幂迭代或小规模梯度） | 词表×k 矩阵 + 技能向量（k=128，约 0.3MB） | 构建数百 ms–数秒；查询 <2ms | 可捕捉部分共现语义；实现/数值稳定性/评测成本高，收益不确定 |

### 5.2 数据与文件结构建议（未来若启用）

- 位置：`~/.dsh/skill-router/embeddings.v1.bin` + `embeddings.v1.meta.json`；与 `skills-INDEX.json` 同目录；原子写。
- `meta.json`：`{ schemaVersion:1, modelId, modelRevision, modelSha256, dim, dtype:'float32'|'int8', normalized:true, count, indexContentSha256, builtAt, texts: [{name, contentHash}] }`。内容哈希基于 `name+desc+headings+excerpt`（重建索引时增量重算）；索引内容哈希不匹配则整体失效/后台重建，失败自动回退 BM25F（fail-open）。
- `.bin`：小端 Float32（或量化 int8 + scale）定长拼接，读取用 `fs.readFileSync` + `Float32Array` 视图，避免 JSON 浮点膨胀。
- 融合方式（保持现有不变量）：先按 BM25F 基础分过门槛得到 `eligible`，再在 eligible 内做 `final = bm25Norm + λ * cosine(query, skill)`（或 RRF）并继续应用有界反馈 boost；embedding 只重排已有合格候选，不凭空创造低于门槛候选。返回解释字段 `baseScore/boost/denseScore/fusion`。
- 接口预留：`searchEntries(entries, query, limit, options)` 的第 4 参数已经接受 `{ boosts }`，后续可加 `rerank` / `embeddingProvider` 可选字段而不破坏旧调用；`applyScoreBoosts` 是唯一的反馈重排入口；`getBoosts` 输出稳定 Map 可直接接入。默认不自动加载模型，任何增强都是显式 opt-in 的可选适配器。

### 5.3 为何本版只上「反馈 boosts + BM25F」

1. **零依赖/可自包含**：插件目前零运行时依赖，CI 可完全离线合成 fixture；引入 onnxruntime/模型会显著扩大包体、增加平台矩阵与模型许可/下载完整性风险。
2. **确定性与性能**：BM25F 热路由约 6–10ms/次，远低于 50ms 预算；反馈 boost 只是 O(候选数) 乘法，无额外 I/O（由调用方显式喂 Map），且评测结果可复现。ONNX 冷加载/跨平台数值差异会破坏 hermetic 测试稳定性。
3. **收益/风险比**：当前中文概念表 + 别名 + 字段加权在真实索引评测 100%；主要遗留问题曾来自元噪声误触发与缺乏个性化，分别由高精度元过滤与有界反馈闭环解决。embedding 的语义增益尚未被数据证明，投入产出不确定。
4. **可解释与可回滚**：反馈只做 ±15% 乘性微调，有 `baseScore/boost` 可解释、`resetFeedback` 可回滚、20 条窗口防过拟合；模型重排黑盒更难解释/回滚。

### 5.4 未来数据需求与上线门禁

- 评测集扩到 300–500 条：包含真实口语、跨领域同义改写、多意图（≥2 意图）、近义技能难例、无匹配负例与元噪声；保留固定金集防过拟合。
- 反馈数据：先在本地积累（建议单技能≥20 条有效反馈再启用更重个性化）；隐私上仅本地存储，`resetFeedback` 可清空。
- A/B 指标：Top1/Top3、MRR/NDCG@3、多意图覆盖、噪声跳过/元噪声跳过、无匹配假阳性率、P50/P95 路由延迟、冷启动/内存、离线重排耗时；模型需 pinned revision + sha256 + 降级开关，任何指标退化自动回退 BM25F+boost。

## 6. 测试与验收

- `node test/feedback.test.mjs`：6/6 通过（路径/校验/持久化与原子写/boost 正负抵消 clamp 窗口/历史有界与容错/摘要与 reset）。
- `node test/search.test.mjs`：14/14 通过（原 12 + beats 2：第 4 参数兼容与有界/clamp/不造候选/不修改输入）。
- `node test/routing.test.mjs`：15/15 通过（原 12 + boosts 重排与门槛 2 + 元噪声过滤 1）。
- `node tools/eval-routing.mjs`：PASS（真实索引 517 条，129 条评测集全部阈值达标）。
- `node test/eval.test.mjs`（CI engineer 并发更新后的版本）：17/17 通过；合成 fixture 下 `tools/eval-routing.mjs` 也 PASS。
- 未触碰 `index.js`/`package.json`/`README`/`test/eval.test.mjs`/`test/guard.test.mjs`；未 commit/push。

## 7. 残余风险与后续

1. **反馈本地可被手改/刷分**：`feedback.json` 位于本地用户目录，无多用户鉴权；已用 ±0.15 clamp + 最近 20 条窗口 + 500 条历史上界缓解，仍建议 Lead 在 `skill_feedback` 工具描述里提示别批量刷分，并提供 reset。
2. **boost 只影响已过门槛候选**：这是有意的安全不变量；对「本来零匹配」的个性化需求无效，需要未来 embedding/语义召回补足。
3. **负反馈与 max=3 截断**：若候选超过 3 个且分数接近，-15% 可能让原本第 3 的候选掉出卡片（仍在 eligible 内）；这是有界重排的预期，高相关大幅领先者不会掉（单测覆盖）。如需更保守可将 `MAX_ABS_BOOST` 降到 0.10。
4. **元对话过滤是启发式规则**：可能对全新表达漏判（继续注入）或把「关于路由的开发任务」误判（若未含开发动词）；已用开发意图白名单 + 17 条元噪声 + 10 条非元对话回归固定，建议后续从真实日志补充样本。
5. **评测集规模仍小且偏向已知短语**：129 条上 100% 不代表开放世界泛化；合成 fixture 下 Top1 90.9% 显示结构差异敏感性，门槛留有余量。后续需扩充真实长尾/多意图难例并持续对比 BASELINE_0_4_0。
6. **embedding/重排仍为纸面评估**：延迟/内存/收益为估算，未引入模型与依赖；如后续落地需补齐平台矩阵、离线模型分发与独立评测。
7. **`index.js` 尚未接线**：`skill_feedback` 工具、doctor 摘要、routeOptions 传 `getBoosts({ home })` 需 Lead 在集成阶段完成；本模块 API 稳定可直接调用。`search.js` 的 `HOME` 在模块导入时固定（既有行为），feedback 默认路径每次调用动态解析，测试/多环境请显式传 `home`/`file`。
