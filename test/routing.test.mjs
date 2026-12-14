// 自动路由单测：中英概念扩展、模糊需求检索、pre-step 用户消息过滤、路由卡渲染。
// 用小型夹具索引，不依赖本机真实索引内容。
import assert from 'node:assert/strict'
import { analyzeQuery, searchEntries } from '../lib/search.js'
import { routeTask, extractUserTask, cleanTaskText, renderRoutingCard, clarificationFor } from '../lib/router.js'

const fixture = [
  {
    name: 'diagnosing-bugs', family: '工程',
    desc: 'Diagnosis loop for hard bugs and performance regressions. Use when the user says diagnose or debug this, or reports something broken.',
    headings: ['Reproduce the bug', 'Root cause', 'Regression test'],
    excerpt: 'Find the root cause of a hard bug before changing code. Build a failing reproduction first.',
  },
  {
    name: 'improve-codebase-architecture', family: '工程',
    desc: 'Scan a codebase for deepening opportunities, then grill through whichever one you pick.',
    headings: ['Deepening opportunities', 'Refactor safely'],
    excerpt: 'Look for shallow modules and improve the architecture of the codebase.',
  },
  {
    name: 'codebase-design', family: '工程',
    desc: 'Shared vocabulary for designing deep modules. Use when the user wants to design or improve a module interface.',
    headings: ['Deep modules', 'Interfaces'], excerpt: 'Design deep modules behind a small interface.',
  },
  {
    name: 'no-comments', family: '工程',
    desc: 'Audit comments and replace them with code, types and tests.',
    headings: ['Delete comments', 'Encode the rule in structure'],
    excerpt: 'Remove comments from the codebase when the rule can be encoded in code or tests.',
  },
  {
    name: 'email-marketing', family: '营销',
    desc: 'Plan email marketing campaigns and newsletters.',
    headings: ['Subject lines', 'Campaigns'], excerpt: 'Write email sequences for marketing campaigns.',
  },
]

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

check('analyzeQuery 把「重构」扩展成 refactor/architecture 并带中文理由', () => {
  const q = analyzeQuery('这段代码太绕了，想重构一下')
  assert.ok(q.terms.has('refactor') || q.terms.has('refactoring') || q.terms.has('architecture'), [...q.terms.keys()].join(','))
  assert.ok(q.concepts.some(c => c.includes('重构') || c.includes('架构')))
})

check('模糊中文需求「这个功能老出 bug，帮我查一下根因」路由到 diagnosing-bugs', () => {
  const hits = routeTask(fixture, '这个功能老出 bug，帮我查一下根因', { minScore: 0.1 })
  assert.equal(hits[0]?.name, 'diagnosing-bugs', `实际: ${hits.map(h => `${h.name}(${h.score})`).join(', ')}`)
  assert.ok(hits[0].matchedConcepts.some(c => c.includes('调试') || c.includes('根因')))
})

check('模糊中文需求「代码太绕，想重新设计」命中架构类技能而不是 UI 设计', () => {
  const hits = routeTask(fixture, '这段代码太绕了，想重新设计一下', { minScore: 0.1 })
  const names = hits.map(h => h.name)
  assert.ok(names.includes('codebase-design') || names.includes('improve-codebase-architecture'), names.join(','))
  assert.ok(!names.includes('email-marketing'))
})

check('分析型需求「哪些注释可以删掉」命中 no-comments', () => {
  const hits = searchEntries(fixture, '代码里注释太多，哪些可以删掉', 5)
  assert.equal(hits[0]?.name, 'no-comments', hits.map(h => `${h.name}(${h.score})`).join(', '))
})

check('无关任务「今天天气怎么样」不给候选（宁缺毋滥）', () => {
  const hits = routeTask(fixture, '今天天气怎么样', { minScore: 0.1 })
  assert.equal(hits.length, 0, hits.map(h => h.name).join(','))
})

check('extractUserTask 只取 user 与 agent-message，跳过目录、注入与结算通知', () => {
  const text = extractUserTask([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看下这个 bug' }] },
    { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '目录噪声' }] },
    { role: 'user', source: { kind: 'skill-router-advice' }, content: [{ type: 'text', text: '旧路由卡' }] },
    { role: 'user', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: '子代理结束通知' }] },
    { role: 'user', source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text: '子任务：帮我评审这个改动' }] },
  ])
  assert.ok(text.includes('帮我看下这个 bug'))
  assert.ok(text.includes('子任务：帮我评审这个改动'))
  assert.ok(!text.includes('目录噪声') && !text.includes('旧路由卡') && !text.includes('结束通知'))
})

check('cleanTaskText 跳过显式 /skill 手势与代码块', () => {
  assert.equal(cleanTaskText('/tdd 做一个新功能'), '')
  const cleaned = cleanTaskText('帮我重构这段代码\n```js\nconst x = 1\n```')
  assert.ok(!cleaned.includes('const x'), cleaned)
})

check('renderRoutingCard 含候选名、理由、load_skill 指令且体积有界', () => {
  const hits = routeTask(fixture, '这个功能老出 bug，帮我查一下根因', { minScore: 0.1 })
  const card = renderRoutingCard(fixture.length, hits)
  assert.ok(card.includes('diagnosing-bugs'))
  assert.ok(card.includes('load_skill'))
  assert.ok(card.startsWith('<system-reminder>') && card.endsWith('</system-reminder>'))
  assert.ok(card.length < 1600, `路由卡过长: ${card.length}`)
})

check('clarificationFor：保留口语测试特判、原返回形态与旧文案；明确测试类型不澄清', () => {
  const expectedReason = '没有说明是要写测试、跑现有测试还是做验收'
  const expectedQuestion = '你说的「测试」是指哪一类：给功能写/补自动化测试（TDD）、运行现有测试，还是做功能/界面验收？'
  for (const q of ['测试一下', '跑测试', '我们来测试一下', '帮我测试一下这个功能', '运行一下测试', 'testing', 'test it', 'run tests']) {
    const c = clarificationFor(q)
    assert.equal(c?.needed, true, `${q} 应要求澄清`)
    assert.equal(c.kind, undefined, `${q} 应走 0.3.0 测试特判，不额外标 kind`)
    assert.deepEqual(Object.keys(c).sort(), ['needed', 'question', 'reason'], `${q} 返回形态变了`)
    assert.equal(c.reason, expectedReason)
    assert.equal(c.question, expectedQuestion)
  }
  for (const q of ['用 TDD 做一个新功能', '帮我给这个函数写个单元测试', '为这个功能补一条回归测试', '用 vitest 给组件补测试', '用 playwright 写端到端验收测试', 'a/b 测试', '帮我设计一个 A/B 实验方案']) {
    assert.equal(clarificationFor(q), null, `${q} 是明确测试类型，不应要求澄清`)
  }
  const hits = routeTask(fixture, '测试一下', { minScore: 0.1 })
  const card = renderRoutingCard(fixture.length, hits, { clarification: clarificationFor('测试一下') })
  assert.ok(card.includes('测试说法比较口语化') && card.includes('不要硬套 TDD 技能'), '旧测试文案被改动')
})

check('clarificationFor：极短泛化动词短语（含礼貌前缀/语气词/英文）必须澄清且路由卡通用', () => {
  const cases = [
    '优化一下', '整理一下', '改一下', '润色一下', '帮我看看', '处理一下', '看看这个',
    '帮我优化一下', '麻烦帮我改一下', '可以优化一下吗', '这个整理一下', '把这个优化一下',
    '看一下这个', '帮我处理一下', '看下这个', '优化和润色一下', '整理一下顺便润色一下',
    '写一下', '设计一下', '调研一下', '翻译一下', '看看这个吧，谢谢',
    '改改', '帮我弄一下', '调一下', '优化下吧',
    'fix it', 'take a look at this', 'polish this a bit', 'optimize it please', 'clean this up',
  ]
  for (const q of cases) {
    const c = clarificationFor(q)
    assert.equal(c?.needed, true, `${q} 应要求澄清`)
    assert.equal(c.kind, 'generic', `${q} 应走泛化澄清`)
    assert.ok(typeof c.reason === 'string' && c.reason.includes('没有说明'), `${q} reason 缺说明: ${c.reason}`)
    assert.ok(typeof c.question === 'string' && c.question.includes('对象'), `${q} question 应追问对象: ${c.question}`)
    const hits = routeTask(fixture, q, { minScore: 0.1 })
    const card = renderRoutingCard(fixture.length, hits, { clarification: c })
    assert.ok(card.includes('先不要加载或执行任何技能') && card.includes('询问澄清'), `${q} 路由卡没有要求先询问`)
    assert.ok(card.startsWith('<system-reminder>') && card.endsWith('</system-reminder>'))
    assert.ok(!card.includes('不要硬套 TDD 技能'), `${q} 泛化澄清误用了测试专用文案`)
    assert.ok(card.length < 1600, `${q} 路由卡过长: ${card.length}`)
  }
  const cardWithHit = renderRoutingCard(5, [{ name: 'sample-skill', desc: '示例描述' }], { clarification: clarificationFor('优化一下') })
  assert.ok(cardWithHit.includes('sample-skill') && cardWithHit.includes('暂不加载'), '泛化澄清应把候选标为暂不加载')
  const multi = clarificationFor('优化和润色一下')
  assert.ok(multi.matched.includes('优化') && multi.matched.includes('润色'), `多动作识别失败: ${multi.matched}`)
  assert.ok(multi.reason.includes('先后顺序') || multi.reason.includes('多个泛化动作'), multi.reason)
})

check('clarificationFor：带具体对象/明确结果的句子不澄清（含具体测试需求）', () => {
  const specific = [
    '优化一下这个 SQL 查询的执行计划，把慢查询降到 200ms 内',
    '帮我看看这个 bug 为什么报错',
    '润色一下这段产品发布文案，让它更口语化',
    '整理一下这份会议纪要的 Action Items',
    '改一下登录接口的错误处理逻辑',
    '看看这个页面在移动端为什么错位',
    '处理一下这个支付回调偶发失败的问题',
    '把这段代码的可读性优化一下',
    '把登录页面的文案润色一下',
    '改一下这个函数的命名',
    '帮我整理这份 Excel 销售数据，按月份汇总',
    '优化一下首页的加载性能，首屏控制在 1 秒内',
    '改一下报名表的字段校验规则',
    '重构这个模块的依赖注入',
    '审查一下这份合同的违约条款',
    'fix the login bug in auth.js',
    'review this PR for security issues',
    'optimize the checkout API latency',
    '用 TDD 做一个新功能',
    '帮我给这个函数写个单元测试',
    '为这个功能补一条回归测试',
  ]
  for (const q of specific) assert.equal(clarificationFor(q), null, `${q} 不应误报澄清`)
  for (const q of ['', '   ', null, undefined]) assert.equal(clarificationFor(q), null, `${String(q)} 应返回 null`)
})

check('routeTask 返回形态不变：仍为带 name/score/matchedConcepts 的候选数组', () => {
  for (const q of ['这个功能老出 bug，帮我查一下根因', '优化一下', '测试一下']) {
    const hits = routeTask(fixture, q, { minScore: 0.1 })
    assert.ok(Array.isArray(hits))
    assert.ok(hits.length <= 3)
    for (const h of hits) {
      assert.equal(typeof h.name, 'string')
      assert.equal(typeof h.score, 'number')
      assert.ok(Array.isArray(h.matchedConcepts))
      assert.ok(Array.isArray(h.matchedTerms))
      assert.equal(typeof h.desc, 'string')
    }
  }
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
