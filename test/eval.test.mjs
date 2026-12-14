// 评测阈值测试：在真实索引上运行 tools/eval-routing.mjs 的评测逻辑，对指标设门禁。
// 阈值在 tools/eval-routing.mjs 的 THRESHOLDS 中集中定义（刻意留有余量，不按 100% 过拟合）。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  evaluateRouting, formatReport, formatVerbose, THRESHOLDS, EVAL_DATASET, BASELINE_0_3_0,
} from '../tools/eval-routing.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const result = evaluateRouting()
const m = result.metrics

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

console.log('== eval metrics ==')
console.log(JSON.stringify({
  indexEntries: result.index.entries,
  top1Rate: m.top1Rate, top3Rate: m.top3Rate, vagueHitRate: m.vagueHitRate,
  testClarifyRate: m.testClarifyRate, genericClarifyRate: m.genericClarifyRate,
  clarifyRecall: m.clarifyRecall, noClarifyAccuracy: m.noClarifyAccuracy,
  skipAccuracy: m.skipAccuracy, clarifyAccuracy: m.clarifyAccuracy,
  coldLoadMs: m.coldLoadMs, hotLoadMs: m.hotLoadMs,
  coldRouteMs: m.coldRouteMs, hotRouteAvgMs: m.hotRouteAvgMs, hotRouteMaxMs: m.hotRouteMaxMs,
}, null, 2))

check('评测集覆盖五类场景且规模合理（防止靠删样本过门禁）', () => {
  assert.ok(EVAL_DATASET.clear.length >= 20, `清晰需求样本只有 ${EVAL_DATASET.clear.length}`)
  assert.ok(EVAL_DATASET.vague.length >= 8, `模糊需求样本只有 ${EVAL_DATASET.vague.length}`)
  assert.ok(EVAL_DATASET.clarify.test.length >= 5, '口语测试正例不足')
  assert.ok(EVAL_DATASET.clarify.generic.length >= 15, '短泛化正例不足')
  assert.ok(EVAL_DATASET.noClarify.test.length >= 8, '具体测试反例不足')
  assert.ok(EVAL_DATASET.noClarify.genericWithObject.length >= 15, '带对象泛化动词反例不足')
  assert.ok(EVAL_DATASET.noise.length >= 10, '噪声样本不足')
})

check('真实索引已加载（> 300 条）', () => {
  assert.ok(result.index.entries > 300, `索引只有 ${result.index.entries} 条（${result.index.source}）`)
})

check('清晰需求 Top1 命中率达阈值', () => {
  assert.ok(m.top1Rate >= THRESHOLDS.top1Rate, `Top1 ${m.top1Count}/${m.clearCount}=${m.top1Rate} < ${THRESHOLDS.top1Rate}`)
})

check('清晰需求 Top3 命中率达阈值且不低于 Top1', () => {
  assert.ok(m.top3Rate >= THRESHOLDS.top3Rate, `Top3 ${m.top3Count}/${m.clearCount}=${m.top3Rate} < ${THRESHOLDS.top3Rate}`)
  assert.ok(m.top3Rate >= m.top1Rate)
})

check('模糊但领域相关的需求命中候选（不静默丢弃）', () => {
  assert.ok(m.vagueHitRate >= THRESHOLDS.vagueHitRate, `候选命中率 ${m.vagueHitCount}/${m.vagueCount}=${m.vagueHitRate} < ${THRESHOLDS.vagueHitRate}`)
})

check('口语测试必须澄清且路由卡要求先询问', () => {
  assert.ok(m.testClarifyRate >= THRESHOLDS.testClarifyRate, `口语测试澄清率 ${m.testClarifyPassCount}/${m.testClarifyCount}=${m.testClarifyRate} < ${THRESHOLDS.testClarifyRate}`)
  for (const d of result.details.clarify.filter(x => x.group === 'test')) {
    assert.equal(d.pass, true, `口语测试未正确澄清: ${d.query}`)
  }
})

check('极短泛化动词短语必须澄清且路由卡通用文案正确', () => {
  assert.ok(m.genericClarifyRate >= THRESHOLDS.genericClarifyRate, `泛化澄清率 ${m.genericClarifyPassCount}/${m.genericClarifyCount}=${m.genericClarifyRate} < ${THRESHOLDS.genericClarifyRate}`)
  assert.ok(m.clarifyRecall >= THRESHOLDS.clarifyRecall, `澄清召回率 ${m.clarifyPassCount}/${m.clarifyCount}=${m.clarifyRecall} < ${THRESHOLDS.clarifyRecall}`)
})

check('具体测试需求不澄清（不误报）', () => {
  for (const d of result.details.noClarify.filter(x => x.group === 'specific-test')) {
    assert.equal(d.pass, true, `具体测试被误报澄清: ${d.query} → ${d.actual}`)
  }
  assert.ok(m.noClarifyAccuracy >= THRESHOLDS.noClarifyAccuracy, `具体需求不澄清准确率 ${m.noClarifyPassCount}/${m.noClarifyCount}=${m.noClarifyAccuracy} < ${THRESHOLDS.noClarifyAccuracy}`)
})

check('带具体对象的泛化动词需求不澄清（高精度）', () => {
  const group = result.details.noClarify.filter(x => x.group === 'specific-object')
  const passed = group.filter(x => x.pass).length
  const rate = passed / group.length
  assert.ok(rate >= THRESHOLDS.noClarifyAccuracy, `带对象需求不澄清率 ${passed}/${group.length}=${rate} < ${THRESHOLDS.noClarifyAccuracy}`)
})

check('噪声任务不注入（routeTask 跳过且不澄清）', () => {
  assert.ok(m.skipAccuracy >= THRESHOLDS.skipAccuracy, `噪声跳过准确率 ${m.noiseSkippedCount}/${m.noiseCount}=${m.skipAccuracy} < ${THRESHOLDS.skipAccuracy}`)
})

check('综合澄清准确率达阈值', () => {
  assert.ok(m.clarifyAccuracy >= THRESHOLDS.clarifyAccuracy, `综合澄清准确率 ${m.clarifyAccuracy} < ${THRESHOLDS.clarifyAccuracy}`)
})

check('热路径性能：平均路由 < 50ms，热缓存 loadIndex < 50ms 且快于冷加载', () => {
  assert.ok(Number.isFinite(m.hotRouteAvgMs), '缺少热路由耗时采样')
  assert.ok(m.hotRouteAvgMs < THRESHOLDS.maxAvgHotRouteMs, `热路由平均 ${m.hotRouteAvgMs}ms >= ${THRESHOLDS.maxAvgHotRouteMs}ms`)
  assert.ok(m.hotLoadMs < THRESHOLDS.maxAvgHotLoadMs, `热加载平均 ${m.hotLoadMs}ms >= ${THRESHOLDS.maxAvgHotLoadMs}ms`)
  assert.ok(m.hotLoadMs < m.coldLoadMs, `热加载 ${m.hotLoadMs}ms 应快于冷加载 ${m.coldLoadMs}ms`)
})

check('阈值设置留有余量（非 100% 过拟合门槛）', () => {
  for (const key of ['top1Rate', 'top3Rate', 'vagueHitRate', 'testClarifyRate', 'genericClarifyRate', 'clarifyRecall', 'noClarifyAccuracy', 'skipAccuracy', 'clarifyAccuracy']) {
    const v = THRESHOLDS[key]
    assert.ok(typeof v === 'number' && v >= 0.8 && v < 1, `阈值 ${key}=${v} 应 >=0.8 且 <1`)
  }
  assert.ok(THRESHOLDS.maxAvgHotRouteMs === 50)
  assert.ok(THRESHOLDS.maxAvgHotLoadMs === 50)
})

check('基线常量齐全，泛化澄清相对 0.3.0 有提升', () => {
  for (const key of ['top1Rate', 'top3Rate', 'vagueHitRate', 'testClarifyRate', 'genericClarifyRate', 'clarifyRecall', 'noClarifyAccuracy', 'skipAccuracy', 'clarifyAccuracy', 'coldLoadMs', 'hotLoadMs', 'coldRouteMs', 'hotRouteAvgMs']) {
    assert.ok(BASELINE_0_3_0[key] != null, `基线缺少 ${key}`)
  }
  assert.ok(m.genericClarifyRate > BASELINE_0_3_0.genericClarifyRate, '泛化澄清率相对 0.3.0 未提升')
  assert.ok(m.clarifyAccuracy >= BASELINE_0_3_0.clarifyAccuracy, '综合澄清准确率相对 0.3.0 退步')
})

check('formatReport 输出全部指标、基线对比与 PASS 结论', () => {
  const text = formatReport(result)
  for (const label of ['Top1', 'Top3', '模糊', '口语测试', '短泛化', '具体需求不澄清', '跳过', '综合澄清准确率', '耗时', '基线对比', 'RESULT: PASS']) {
    assert.ok(text.includes(label), `报告缺少「${label}」`)
  }
  assert.ok(result.passed && result.failures.length === 0, `门禁失败: ${result.failures.join('; ')}`)
  const verbose = formatVerbose(result)
  assert.ok(verbose.includes('── 明细 ──') && verbose.includes('[必须澄清/generic]'))
})

check('CLI 可独立 node 运行（--json 输出可解析且退出码 0）', () => {
  const out = execFileSync(process.execPath, [path.join(repoRoot, 'tools', 'eval-routing.mjs'), '--json'], {
    cwd: repoRoot, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  })
  const parsed = JSON.parse(out)
  assert.equal(parsed.passed, true, `CLI 报告未通过: ${(parsed.failures ?? []).join('; ')}`)
  assert.equal(typeof parsed.metrics.top1Rate, 'number')
  assert.equal(typeof parsed.metrics.hotRouteAvgMs, 'number')
  assert.equal(parsed.index.entries, result.index.entries)
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
