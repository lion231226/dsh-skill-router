// 最小单测：对真实索引跑检索与加载（无测试框架，失败即非零退出）
import assert from 'node:assert/strict'
import { loadIndex, searchEntries, loadSkillBody, indexStats } from '../lib/search.js'
import { routeTask, clarificationFor, renderRoutingCard } from '../lib/router.js'

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

const index = loadIndex()
console.log('index:', JSON.stringify(indexStats()))

check('索引已加载且条目数 > 300', () => {
  assert.ok(index.entries.length > 300, `只有 ${index.entries.length} 条`)
})

check('gsap 滚动 → 首位命中 gsap-scrolltrigger', () => {
  const hits = searchEntries(index.entries, 'gsap 滚动', 8)
  assert.equal(hits[0]?.name, 'gsap-scrolltrigger', `实际首位: ${hits[0]?.name}`)
})

check('a/b 测试 → 命中 ab-test-setup', () => {
  const hits = searchEntries(index.entries, 'a/b 测试', 10)
  assert.ok(hits.some(h => h.name === 'ab-test-setup'), `命中: ${hits.map(h => h.name).join(',')}`)
})

check('定价页 → 命中 pricing-page 或 pricing-strategy', () => {
  const hits = searchEntries(index.entries, '定价页', 10)
  assert.ok(hits.some(h => /^pricing-/.test(h.name)), `命中: ${hits.map(h => h.name).join(',')}`)
})

check('pptx → 至少一条命中', () => {
  assert.ok(searchEntries(index.entries, 'pptx', 8).length > 0)
})

check('复利（对照）→ 无金融计算类误命中', () => {
  const hits = searchEntries(index.entries, '复利', 8)
  assert.equal(hits.length, 0, `误命中: ${hits.map(h => h.name).join(',')}`)
})

check('口语测试「我们来测试一下 / 跑测试 / 帮我测试一下这个功能」→ 不丢弃，进入路由并要求澄清', () => {
  for (const q of ['我们来测试一下', '跑测试', '帮我测试一下这个功能', '运行一下测试', '测试']) {
    const hits = routeTask(index.entries, q)
    assert.ok(hits.length > 0, `${q} 被静默丢弃了`)
    const c = clarificationFor(q)
    assert.equal(c?.needed, true, `${q} 未标记澄清`)
    const card = renderRoutingCard(index.entries.length, hits, { clarification: c })
    assert.ok(card.includes('先不要加载或执行任何技能') && card.includes('询问澄清'), `${q} 路由卡没有要求先询问`)
  }
})

check('具体测试需求「用 TDD 做功能 / 给函数写单元测试」→ 命中测试类技能且不要求澄清', () => {
  for (const q of ['用 TDD 做一个新功能', '帮我给这个函数写个单元测试', '为这个功能补一条回归测试']) {
    const hits = routeTask(index.entries, q)
    assert.ok(hits.some(h => /tdd|test-driven-development/.test(h.name)), `${q}: ${hits.map(h => h.name).join(', ')}`)
    assert.equal(clarificationFor(q), null, `${q} 不应要求澄清`)
  }
})

check('load_skill 能读已归档技能正文', () => {
  const res = loadSkillBody('ab-test-setup', { entries: index.entries })
  assert.equal(res.found, true)
  assert.ok(res.text.length > 500, `正文只有 ${res.text.length} 字符`)
  assert.ok(!res.text.startsWith('---'), 'frontmatter 未剥离')
})

check('load_skill 对不存在技能给出相近建议', () => {
  const res = loadSkillBody('gsap-scroltrigger', { entries: index.entries })
  assert.equal(res.found, false)
  assert.match(res.text, /相近|索引里有/)
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
