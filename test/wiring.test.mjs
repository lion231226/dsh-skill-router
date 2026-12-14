// 接线测试：用 mock ctx 跑 apply()，断言 13 个工具都注册、名字正确、disposer 可回收。
// 不依赖宿主运行时，能在 node 里直接跑。
import assert from 'node:assert/strict'
import { apply, inject } from '../index.js'

const registered = []
const disposed = []
const hooks = new Map()
const ctx = {
  tools: {
    register(tool) {
      registered.push(tool)
      return () => disposed.push(tool.name)
    },
  },
  on(event, listener) {
    hooks.set(event, listener)
    return () => disposed.push(`hook:${event}`)
  },
  logger: { info() {}, warn() {}, error() {} },
}

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

let dispose
check('inject 声明 tools 服务', () => {
  assert.deepEqual(inject, ['tools'])
})
check('apply 不抛且注册 13 个工具', () => {
  // 接线测试不启动 Watchdog / 不写真实审计；Watchdog 另有专门单测。
  dispose = apply(ctx, { watchdog: false, audit: false })
  assert.equal(registered.length, 13, `实际 ${registered.length}: ${registered.map(t => t.name).join(',')}`)
})
check('注册 agent/pre-step 自动路由钩子', () => {
  assert.equal(typeof hooks.get('agent/pre-step'), 'function')
})
check('工具名齐全', () => {
  const names = registered.map(t => t.name).sort()
  assert.deepEqual(names, [
    'archive_skills', 'demote_skill', 'load_skill', 'promote_skill',
    'rebuild_skill_index', 'release_quarantine', 'restore_skills', 'route_preview',
    'search_skills', 'skill_doctor', 'skill_feedback', 'skill_sources', 'sync_skill_sources',
  ])
})
check('每个工具都有 name/description/parameters/execute/output', () => {
  for (const t of registered) {
    assert.ok(t.name, 'name')
    assert.ok(typeof t.description === 'string' && t.description.length > 20, `${t.name} description`)
    assert.ok(t.parameters && typeof t.parameters === 'object', `${t.name} parameters`)
    assert.ok(typeof t.execute === 'function', `${t.name} execute`)
    assert.ok(t.output && t.output.schema && typeof t.output.render === 'function', `${t.name} output`)
  }
})
check('必填参数声明正确（defineTool 已归一为 JSON Schema）', () => {
  const byName = Object.fromEntries(registered.map(t => [t.name, t]))
  const requires = (tool, field) => (tool.parameters.required ?? []).includes(field)
  assert.equal(byName.search_skills.parameters.type, 'object')
  assert.ok(requires(byName.search_skills, 'query'))
  assert.ok(requires(byName.load_skill, 'name'))
  assert.ok(requires(byName.archive_skills, 'names'))
  assert.ok(requires(byName.restore_skills, 'names'))
  assert.ok(requires(byName.promote_skill, 'name'))
  assert.ok(requires(byName.demote_skill, 'name'))
  assert.ok(requires(byName.route_preview, 'task'))
  assert.ok(requires(byName.release_quarantine, 'name'))
  assert.ok(requires(byName.skill_feedback, 'skill'))
  assert.ok(requires(byName.skill_feedback, 'helpful'))
  assert.ok(!requires(byName.search_skills, 'limit'), 'limit 应为可选')
})
check('disposer 释放全部 13 个工具、pre-step 与运行时护栏钩子', () => {
  dispose()
  assert.equal(disposed.length, 16)
  assert.ok(disposed.includes('hook:agent/pre-step'))
  assert.ok(disposed.includes('hook:tools/pre-execute'))
  assert.ok(disposed.includes('hook:session/disposed'))
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
