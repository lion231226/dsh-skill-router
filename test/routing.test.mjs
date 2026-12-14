// 自动路由单测：中英概念扩展、模糊需求检索、pre-step 用户消息过滤、路由卡渲染。
// 用小型夹具索引，不依赖本机真实索引内容。
import assert from 'node:assert/strict'
import { analyzeQuery, searchEntries } from '../lib/search.js'
import { routeTask, extractUserTask, cleanTaskText, renderRoutingCard } from '../lib/router.js'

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

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
