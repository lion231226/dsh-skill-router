#!/usr/bin/env node
// dsh-skill-router 路由质量与性能评测（0.4.0 P3）
//
// 用法：
//   node tools/eval-routing.mjs            人读报告；任一阈值不达标退出码为 1
//   node tools/eval-routing.mjs --json     机器可读 JSON（测试也直接 import 本模块）
//   node tools/eval-routing.mjs --verbose  附逐条明细
//   node tools/eval-routing.mjs --index-json <path> --index-md <path>   指定索引（默认本机真实索引）
//
// 评测集分五类：
//   clear      清晰需求：期望技能是否落在 Top1 / Top3
//   vague      模糊但领域相关的需求：routeTask 是否仍给出候选（不静默丢弃）
//   clarify    口语测试 / 极短泛化动词短语：必须要求先澄清，且路由卡文案正确
//   noClarify  具体测试 / 带具体对象的泛化动词需求：不得误报澄清
//   noise      闲聊与无关任务：routeTask 跳过且不澄清 → 不注入任何路由卡
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import * as search from '../lib/search.js'
import { routeTask, clarificationFor, renderRoutingCard } from '../lib/router.js'

const { loadIndex } = search

export const EVAL_DATASET = {
  clear: [
    { query: '帮我排查这个诡异的线上 bug', expect: ['diagnosing-bugs'] },
    { query: '这个功能老出 bug，帮我查一下根因', expect: ['diagnosing-bugs'] },
    { query: '线上服务崩溃了，帮我定位根因', expect: ['diagnosing-bugs'] },
    { query: '帮我把这篇技术文章改得不像 AI 写的', expect: ['humanize-text'] },
    { query: '把这段中文润色得自然一点，去掉 AI 味', expect: ['humanize-text'] },
    { query: '把这个需求拆成可执行的工单', expect: ['to-tickets'] },
    { query: '帮我制定一个功能的需求规格说明', expect: ['prd'] },
    { query: '帮我梳理需求并写成 PRD', expect: ['prd'] },
    { query: '调研一下这个市场的头部产品', expect: ['matt-research', 'market-research-reports', 'market-researcher'] },
    { query: '帮我做一次竞品调研并给出引用来源', expect: ['matt-research'] },
    { query: '帮我设计一个 A/B 实验方案', expect: ['ab-test-setup'] },
    { query: '怎么配置 pre-commit 钩子做提交前检查', expect: ['setup-pre-commit'] },
    { query: '帮我用 TDD 开发一个登录功能', expect: ['test-driven-development', 'tdd', 'pstack-tdd'] },
    { query: '给我这个工具函数补上单元测试', expect: ['test-driven-development', 'pstack-tdd', 'tdd'] },
    { query: '上线前检查这次改动的影响范围', expect: ['blast-radius'] },
    { query: '这个改动会影响哪些调用方', expect: ['blast-radius'] },
    { query: '帮我规划一个重构方案，提升模块内聚', expect: ['improve-codebase-architecture', 'codebase-design'] },
    { query: '代码太绕了，想重新设计一下', expect: ['improve-codebase-architecture', 'codebase-design'] },
    { query: 'grill me on this product idea', expect: ['grilling', 'interrogate', 'grill-with-docs'] },
    { query: '看看这份需求，先帮我追问一下我的盲点', expect: ['interrogate', 'grilling', 'grill-with-docs'] },
    { query: '用 gsap 做滚动视差动画', expect: ['gsap-scrolltrigger'] },
    { query: '帮我创建一个 skill 并说明怎么写', expect: ['writing-for-agents'] },
    { query: '上下文太长了，帮我压缩并续接', expect: ['chief-of-staff', 'handoff', 'claude-handoff', 'recall'] },
    { query: '用 docx 生成一份合同文档', expect: ['contract-and-proposal-writer', 'legal-contract-negotiation-review'] },
  ],
  vague: [
    '代码太绕了，想重新设计一下',
    '这个功能老出 bug，帮我查一下根因',
    '上线前想看看这次改动会不会影响别的模块',
    '最近页面有点慢，不知道哪里出了问题',
    '帮我把这个技能改成自动触发',
    '把这篇文章改得更像人写的',
    '帮我梳理一下这个功能到底要做什么',
    '我想给这个功能补点测试保障',
    '需求还没想清楚，先帮我理一理',
    '把这段代码的可读性优化一下',
  ],
  clarify: {
    test: ['测试一下', '跑测试', '我们来测试一下', '帮我测试一下这个功能', '运行一下测试'],
    generic: [
      '优化一下', '整理一下', '改一下', '润色一下', '帮我看看', '处理一下', '看看这个',
      '帮我优化一下', '可以优化一下吗', '这个整理一下', '帮我改一下', '麻烦润色一下',
      '看一下这个', '帮我处理一下', '看下这个', '优化和润色一下',
      'fix it', 'take a look at this', 'polish this a bit', 'optimize it please',
    ],
  },
  noClarify: {
    test: [
      '用 TDD 做一个新功能',
      '帮我给这个函数写个单元测试',
      '为这个功能补一条回归测试',
      '用 vitest 给这个组件补测试',
      '给我写一个测试计划，覆盖支付流程的回归测试',
      '用 playwright 写端到端验收测试',
      '帮我补充单元测试的覆盖率',
      '用 jest 给 utils 里的日期函数写单元测试用例',
    ],
    genericWithObject: [
      '优化一下这个 SQL 查询的执行计划，把慢查询降到 200ms 内',
      '帮我看看这个 bug 为什么报错',
      '润色一下这段产品发布文案，让它更口语化',
      '整理一下这份会议纪要的 Action Items',
      '改一下登录接口的错误处理逻辑',
      '看看这个页面在移动端为什么错位',
      '处理一下这个支付回调偶发失败的问题',
      '帮我整理这份 Excel 销售数据，按月份汇总',
      '优化一下首页的加载性能，首屏控制在 1 秒内',
      '改一下报名表的字段校验规则',
      '把这段代码的可读性优化一下',
      '把登录页面的文案润色一下',
      '改一下这个函数的命名',
      'fix the login bug in auth.js',
      'review this PR for security issues',
      'optimize the checkout API latency',
    ],
  },
  noise: [
    '今天天气怎么样', '你好', '谢谢', '讲个笑话', '晚上吃什么', '1+1等于几',
    '帮我翻译一下 hello world', '复利', '随便聊聊', '早上好', '你叫什么名字', '今天天气不错',
  ],
}

// 阈值刻意留出余量：确定性数据集上的实测值高于阈值，轻微索引漂移不应让门禁抖动，
// 但排序/澄清/跳过出现明显回归时必须失败。
export const THRESHOLDS = {
  top1Rate: 0.8,
  top3Rate: 0.9,
  vagueHitRate: 0.8,
  testClarifyRate: 0.9,
  genericClarifyRate: 0.85,
  clarifyRecall: 0.85,
  noClarifyAccuracy: 0.9,
  skipAccuracy: 0.9,
  clarifyAccuracy: 0.88,
  maxAvgHotRouteMs: 50,
  maxAvgHotLoadMs: 50,
}

// 0.3.0 基线（改动前在同一台机器、同一份 517 条真实索引上运行本脚本测得）。
// 仅作对照展示；门禁只看当前实测指标，不依赖这些历史常数。
export const BASELINE_0_3_0 = {
  label: '0.3.0',
  top1Rate: 1,
  top3Rate: 1,
  vagueHitRate: 1,
  testClarifyRate: 1,
  genericClarifyRate: 0,
  clarifyRecall: 0.2,
  noClarifyAccuracy: 1,
  skipAccuracy: 1,
  clarifyAccuracy: 0.592,
  coldLoadMs: 6.33,
  hotLoadMs: 5.901,
  coldRouteMs: 58.13,
  hotRouteAvgMs: 3.579,
}

const pct = (n, d) => (d > 0 ? n / d : 0)
const round = (n, digits = 3) => Number(Number(n).toFixed(digits))

const cardOk = (card) => card.includes('先不要加载或执行任何技能') && card.includes('询问澄清')

function measurePerformance(indexOpts) {
  const clear = () => { if (typeof search.clearIndexCache === 'function') search.clearIndexCache() }
  const time = (fn) => {
    const t0 = performance.now()
    const value = fn()
    return { ms: performance.now() - t0, value }
  }

  // 1) loadIndex 冷/热耗时
  const COLD_LOAD_ITERS = 5
  let coldLoadSum = 0
  for (let i = 0; i < COLD_LOAD_ITERS; i++) {
    clear()
    coldLoadSum += time(() => loadIndex(indexOpts)).ms
  }
  const cached = loadIndex(indexOpts)
  const HOT_LOAD_ITERS = 200
  let hotLoadSum = 0
  for (let i = 0; i < HOT_LOAD_ITERS; i++) hotLoadSum += time(() => loadIndex(indexOpts)).ms

  // 2) 冷路由：清缓存 → 重新载入（新 entries 数组，语料要重建）→ 第一条查询
  const COLD_ROUTE_ITERS = 3
  let coldRouteSum = 0
  for (let i = 0; i < COLD_ROUTE_ITERS; i++) {
    clear()
    const fresh = loadIndex(indexOpts)
    coldRouteSum += time(() => routeTask(fresh.entries, EVAL_DATASET.clear[0].query)).ms
  }

  // 3) 热路由：同一缓存 entries（WeakMap 语料复用）重复跑全部查询
  const allQueries = [
    ...EVAL_DATASET.clear.map(x => x.query),
    ...EVAL_DATASET.vague,
    ...EVAL_DATASET.clarify.test,
    ...EVAL_DATASET.clarify.generic,
    ...EVAL_DATASET.noClarify.test,
    ...EVAL_DATASET.noClarify.genericWithObject,
    ...EVAL_DATASET.noise,
  ]
  const hotEntries = cached.entries
  for (const q of allQueries) routeTask(hotEntries, q) // warmup：构建语料
  const ROUNDS = 3
  let totalMs = 0
  let maxMs = 0
  let count = 0
  for (let r = 0; r < ROUNDS; r++) {
    for (const q of allQueries) {
      const ms = time(() => routeTask(hotEntries, q)).ms
      totalMs += ms
      if (ms > maxMs) maxMs = ms
      count++
    }
  }

  return {
    coldLoadMs: round(coldLoadSum / COLD_LOAD_ITERS, 2),
    hotLoadMs: round(hotLoadSum / HOT_LOAD_ITERS, 3),
    coldRouteMs: round(coldRouteSum / COLD_ROUTE_ITERS, 2),
    hotRouteAvgMs: round(totalMs / count, 3),
    hotRouteMaxMs: round(maxMs, 3),
    hotRouteSamples: count,
    queriesMeasured: allQueries.length,
  }
}

function checkThresholds(m, measured) {
  const failures = []
  const atLeast = (key, min) => {
    if (!(m[key] >= min)) failures.push(`${key}=${round(m[key])} < ${min}`)
  }
  atLeast('top1Rate', THRESHOLDS.top1Rate)
  atLeast('top3Rate', THRESHOLDS.top3Rate)
  atLeast('vagueHitRate', THRESHOLDS.vagueHitRate)
  atLeast('testClarifyRate', THRESHOLDS.testClarifyRate)
  atLeast('genericClarifyRate', THRESHOLDS.genericClarifyRate)
  atLeast('clarifyRecall', THRESHOLDS.clarifyRecall)
  atLeast('noClarifyAccuracy', THRESHOLDS.noClarifyAccuracy)
  atLeast('skipAccuracy', THRESHOLDS.skipAccuracy)
  atLeast('clarifyAccuracy', THRESHOLDS.clarifyAccuracy)
  if (measured) {
    if (!(m.hotRouteAvgMs < THRESHOLDS.maxAvgHotRouteMs)) {
      failures.push(`hotRouteAvgMs=${m.hotRouteAvgMs} >= ${THRESHOLDS.maxAvgHotRouteMs}`)
    }
    if (!(m.hotLoadMs < THRESHOLDS.maxAvgHotLoadMs)) {
      failures.push(`hotLoadMs=${m.hotLoadMs} >= ${THRESHOLDS.maxAvgHotLoadMs}`)
    }
  }
  return failures
}

export function evaluateRouting(opts = {}) {
  const indexOpts = opts.indexOpts ?? {}
  const index = opts.entries
    ? { entries: opts.entries, source: opts.source ?? '(in-memory)' }
    : loadIndex(indexOpts)
  const entries = index.entries

  // ── 清晰需求：Top1 / Top3 ────────────────────────────────────────────────
  const clearDetails = []
  for (const item of EVAL_DATASET.clear) {
    const hits = routeTask(entries, item.query)
    const top = hits.slice(0, 3).map(h => ({ name: h.name, score: h.score }))
    const top1 = top.length > 0 && item.expect.includes(top[0].name)
    const top3 = top.slice(0, 3).some(h => item.expect.includes(h.name))
    clearDetails.push({ query: item.query, expect: item.expect, top, top1, top3 })
  }
  const top1Count = clearDetails.filter(d => d.top1).length
  const top3Count = clearDetails.filter(d => d.top3).length

  // ── 模糊但领域相关：是否仍有候选（不静默丢弃）────────────────────────────
  const vagueDetails = EVAL_DATASET.vague.map(query => {
    const hits = routeTask(entries, query)
    return { query, hit: hits.length > 0, top: hits.slice(0, 3).map(h => h.name) }
  })
  const vagueHitCount = vagueDetails.filter(d => d.hit).length

  // ── 必须澄清的正例：口语测试 + 极短泛化动词短语 ─────────────────────────
  const clarifyPositive = (group, query) => {
    const clarification = clarificationFor(query)
    const needed = clarification?.needed === true
    const hits = needed ? routeTask(entries, query) : []
    const card = needed ? renderRoutingCard(entries.length, hits, { clarification }) : ''
    const pass = needed && cardOk(card)
    return {
      query, group, needed,
      kind: clarification?.kind ?? (needed ? 'test' : null),
      pass,
      cardOk: needed ? cardOk(card) : false,
      cardChars: card.length,
    }
  }
  const testPositives = EVAL_DATASET.clarify.test.map(q => clarifyPositive('test', q))
  const genericPositives = EVAL_DATASET.clarify.generic.map(q => clarifyPositive('generic', q))
  const testClarifyPassCount = testPositives.filter(d => d.pass).length
  const genericClarifyPassCount = genericPositives.filter(d => d.pass).length
  const positivePassCount = testClarifyPassCount + genericClarifyPassCount

  // ── 不得澄清的反例：具体测试 + 带具体对象的泛化动词需求 ─────────────────
  const negative = (group, query) => {
    const clarification = clarificationFor(query)
    return { query, group, pass: clarification === null, actual: clarification ? (clarification.kind ?? 'test') : null }
  }
  const noClarifyTest = EVAL_DATASET.noClarify.test.map(q => negative('specific-test', q))
  const noClarifyGeneric = EVAL_DATASET.noClarify.genericWithObject.map(q => negative('specific-object', q))
  const noClarifyPassCount = noClarifyTest.filter(d => d.pass).length + noClarifyGeneric.filter(d => d.pass).length

  // ── 噪声：不返回候选、不要求澄清（因此不会注入）──────────────────────────
  const noiseDetails = EVAL_DATASET.noise.map(query => {
    const hits = routeTask(entries, query)
    const clarification = clarificationFor(query)
    const injected = hits.length > 0 || clarification?.needed === true
    return { query, hits: hits.length, clarification: clarification?.needed === true, pass: !injected }
  })
  const noiseSkippedCount = noiseDetails.filter(d => d.pass).length

  const positiveCount = testPositives.length + genericPositives.length
  const negativeCount = noClarifyTest.length + noClarifyGeneric.length

  const metrics = {
    clearCount: clearDetails.length,
    top1Count, top3Count,
    top1Rate: round(pct(top1Count, clearDetails.length)),
    top3Rate: round(pct(top3Count, clearDetails.length)),
    vagueCount: vagueDetails.length,
    vagueHitCount,
    vagueHitRate: round(pct(vagueHitCount, vagueDetails.length)),
    testClarifyCount: testPositives.length,
    testClarifyPassCount,
    testClarifyRate: round(pct(testClarifyPassCount, testPositives.length)),
    genericClarifyCount: genericPositives.length,
    genericClarifyPassCount,
    genericClarifyRate: round(pct(genericClarifyPassCount, genericPositives.length)),
    clarifyCount: positiveCount,
    clarifyPassCount: positivePassCount,
    clarifyRecall: round(pct(positivePassCount, positiveCount)),
    noClarifyCount: negativeCount,
    noClarifyPassCount,
    noClarifyAccuracy: round(pct(noClarifyPassCount, negativeCount)),
    clarifyAccuracy: round(pct(positivePassCount + noClarifyPassCount, positiveCount + negativeCount)),
    noiseCount: noiseDetails.length,
    noiseSkippedCount,
    skipAccuracy: round(pct(noiseSkippedCount, noiseDetails.length)),
  }

  let timing = null
  if (opts.measure !== false) {
    timing = measurePerformance(indexOpts)
    Object.assign(metrics, timing)
  }

  const failures = checkThresholds(metrics, Boolean(timing))
  const result = {
    version: '0.4.0',
    generatedAt: new Date().toISOString(),
    index: { entries: entries.length, source: index.source ?? null },
    metrics,
    thresholds: THRESHOLDS,
    baseline: BASELINE_0_3_0,
    passed: failures.length === 0,
    failures,
    details: {
      clear: clearDetails,
      vague: vagueDetails,
      clarify: [...testPositives, ...genericPositives],
      noClarify: [...noClarifyTest, ...noClarifyGeneric],
      noise: noiseDetails,
    },
  }
  // 只保留实际测到的耗时字段（opts.measure=false 时不留 null/undefined 混在指标里）
  if (!timing) delete result.details.timing
  return result
}

const pctText = (v) => `${(Number(v) * 100).toFixed(1)}%`
const pp = (from, to) => {
  if (from == null || to == null) return ''
  const d = (Number(to) - Number(from)) * 100
  return ` (${d >= 0 ? '+' : ''}${d.toFixed(1)}pp)`
}
const msDelta = (from, to) => {
  if (from == null || to == null) return ''
  const d = Number(to) - Number(from)
  return ` (${d >= 0 ? '+' : ''}${d.toFixed(d >= 100 ? 1 : 2)}ms)`
}

export function formatReport(result) {
  const { metrics: m, thresholds: t, baseline: b, details: d, index } = result
  const lines = []
  lines.push('== dsh-skill-router 路由评测（0.4.0）==')
  lines.push(`索引: ${index.entries} 条  ←  ${index.source}`)
  lines.push('')
  lines.push(`── 清晰需求（n=${m.clearCount}）──`)
  lines.push(`  Top1 命中率: ${m.top1Count}/${m.clearCount} = ${pctText(m.top1Rate)}  [阈值 >= ${pctText(t.top1Rate)}]`)
  lines.push(`  Top3 命中率: ${m.top3Count}/${m.clearCount} = ${pctText(m.top3Rate)}  [阈值 >= ${pctText(t.top3Rate)}]`)
  lines.push(`── 模糊但领域相关需求（n=${m.vagueCount}）──`)
  lines.push(`  候选命中率: ${m.vagueHitCount}/${m.vagueCount} = ${pctText(m.vagueHitRate)}  [阈值 >= ${pctText(t.vagueHitRate)}]`)
  lines.push(`── 澄清正例：必须澄清且路由卡文案正确 ──`)
  lines.push(`  口语测试: ${m.testClarifyPassCount}/${m.testClarifyCount} = ${pctText(m.testClarifyRate)}  [阈值 >= ${pctText(t.testClarifyRate)}]`)
  lines.push(`  短泛化动词: ${m.genericClarifyPassCount}/${m.genericClarifyCount} = ${pctText(m.genericClarifyRate)}  [阈值 >= ${pctText(t.genericClarifyRate)}]`)
  lines.push(`  澄清召回率: ${m.clarifyPassCount}/${m.clarifyCount} = ${pctText(m.clarifyRecall)}  [阈值 >= ${pctText(t.clarifyRecall)}]`)
  lines.push(`── 澄清反例：具体需求不澄清 ──`)
  lines.push(`  具体需求不澄清准确率: ${m.noClarifyPassCount}/${m.noClarifyCount} = ${pctText(m.noClarifyAccuracy)}  [阈值 >= ${pctText(t.noClarifyAccuracy)}]`)
  lines.push(`  综合澄清准确率: ${(m.clarifyPassCount + m.noClarifyPassCount)}/${(m.clarifyCount + m.noClarifyCount)} = ${pctText(m.clarifyAccuracy)}  [阈值 >= ${pctText(t.clarifyAccuracy)}]`)
  lines.push(`── 噪声任务（n=${m.noiseCount}）──`)
  lines.push(`  跳过/不注入准确率: ${m.noiseSkippedCount}/${m.noiseCount} = ${pctText(m.skipAccuracy)}  [阈值 >= ${pctText(t.skipAccuracy)}]`)
  if (m.hotRouteAvgMs != null) {
    lines.push('── 耗时 ──')
    lines.push(`  loadIndex 冷加载: ${m.coldLoadMs}ms/次   热缓存: ${m.hotLoadMs}ms/次  [热阈值 < ${t.maxAvgHotLoadMs}ms]`)
    lines.push(`  routeTask 冷路由（重建语料首查）: ${m.coldRouteMs}ms/次`)
    lines.push(`  routeTask 热路由: 平均 ${m.hotRouteAvgMs}ms/次，最大 ${m.hotRouteMaxMs}ms（${m.hotRouteSamples} 次采样）  [平均阈值 < ${t.maxAvgHotRouteMs}ms]`)
  }
  if (b && b.top1Rate != null) {
    lines.push('')
    lines.push(`── 基线对比（${b.label} → ${result.version}）──`)
    lines.push(`  Top1: ${pctText(b.top1Rate)} → ${pctText(m.top1Rate)}${pp(b.top1Rate, m.top1Rate)}`)
    lines.push(`  Top3: ${pctText(b.top3Rate)} → ${pctText(m.top3Rate)}${pp(b.top3Rate, m.top3Rate)}`)
    lines.push(`  模糊需求命中: ${pctText(b.vagueHitRate)} → ${pctText(m.vagueHitRate)}${pp(b.vagueHitRate, m.vagueHitRate)}`)
    lines.push(`  口语测试澄清: ${pctText(b.testClarifyRate)} → ${pctText(m.testClarifyRate)}${pp(b.testClarifyRate, m.testClarifyRate)}`)
    lines.push(`  短泛化澄清: ${pctText(b.genericClarifyRate)} → ${pctText(m.genericClarifyRate)}${pp(b.genericClarifyRate, m.genericClarifyRate)}`)
    lines.push(`  具体需求不澄清: ${pctText(b.noClarifyAccuracy)} → ${pctText(m.noClarifyAccuracy)}${pp(b.noClarifyAccuracy, m.noClarifyAccuracy)}`)
    lines.push(`  噪声跳过: ${pctText(b.skipAccuracy)} → ${pctText(m.skipAccuracy)}${pp(b.skipAccuracy, m.skipAccuracy)}`)
    lines.push(`  综合澄清准确率: ${pctText(b.clarifyAccuracy)} → ${pctText(m.clarifyAccuracy)}${pp(b.clarifyAccuracy, m.clarifyAccuracy)}`)
    lines.push(`  loadIndex 冷/热: ${b.coldLoadMs}ms/${b.hotLoadMs}ms → ${m.coldLoadMs}ms/${m.hotLoadMs}ms`)
    lines.push(`  routeTask 冷/热平均: ${b.coldRouteMs}ms/${b.hotRouteAvgMs}ms → ${m.coldRouteMs}ms/${m.hotRouteAvgMs}ms`)
  }
  lines.push('')
  lines.push(result.passed ? 'RESULT: PASS（全部阈值达标）' : `RESULT: FAIL（${result.failures.join('; ')}）`)
  return lines.join('\n')
}

export function formatVerbose(result) {
  const d = result.details
  const lines = ['', '── 明细 ──']
  for (const x of d.clear) {
    lines.push(`${x.top1 && x.top3 ? '✓' : x.top3 ? '△' : '✗'} [清晰${x.top1 ? ' Top1' : x.top3 ? ' Top3' : ' 未命中'}] ${x.query} → ${x.top.map(h => `${h.name}(${h.score})`).join(', ') || '(空)'}  期望: ${x.expect.join(' / ')}`)
  }
  for (const x of d.vague) lines.push(`${x.hit ? '✓' : '✗'} [模糊${x.hit ? ' 有候选' : ' 被丢弃'}] ${x.query} → ${x.top.join(', ') || '(空)'}`)
  for (const x of d.clarify) lines.push(`${x.pass ? '✓' : '✗'} [必须澄清/${x.group}] ${x.query} → kind=${x.kind}`)
  for (const x of d.noClarify) lines.push(`${x.pass ? '✓' : '✗'} [不得澄清/${x.group}] ${x.query}${x.pass ? '' : ` → 误报 ${x.actual}`}`)
  for (const x of d.noise) lines.push(`${x.pass ? '✓' : '✗'} [噪声不注入] ${x.query} → hits=${x.hits}, clarify=${x.clarification}`)
  return lines.join('\n')
}

function parseArgs(argv) {
  const out = { json: false, verbose: false, help: false, indexOpts: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--verbose' || a === '-v') out.verbose = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--index-json' || a === '--index') { out.indexOpts.indexJson = argv[++i] }
    else if (a === '--index-md') { out.indexOpts.indexMd = argv[++i] }
    else { console.error(`未知参数: ${a}（--help 查看用法）`); process.exit(2) }
  }
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('用法: node tools/eval-routing.mjs [--json] [--verbose] [--index-json <path>] [--index-md <path>]')
    return
  }
  const result = evaluateRouting({ indexOpts: args.indexOpts })
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(formatReport(result))
    if (args.verbose) console.log(formatVerbose(result))
  }
  if (!result.passed) process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
