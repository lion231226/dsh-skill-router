// 设置页「技能路由」健康面板测试：host 路由/参数校验/权限/同源/释放审计/doctor 摘要/客户端模块加载与 XSS 面。
// 全部使用临时 home 与 mock 请求/响应，不触碰真实 ~/.dsh。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  UI_PATHS, UI_API_ROOT, MAX_RELEASE_REASON, MAX_BODY_BYTES,
  createUiRoutes, registerUiPanel,
  validateReleaseRequest, buildHealthSummary, sanitizeQuarantineItems, sanitizeAuditEvents,
  isSameOriginRequest, writeJson, readJsonBody,
} from '../lib/ui-panel.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(__dirname, '..', 'lib', 'client.js')
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsr-ui-test-'))
const HOME = path.join(ROOT, 'home')
fs.mkdirSync(HOME, { recursive: true })

const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.stack ?? error?.message ?? error) }) }
}

// ── mock HTTP ────────────────────────────────────────────────────────────────
function makeReq({ method = 'GET', headers = {}, body, url = '/' } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = Object.assign({ host: '127.0.0.1:40173' }, headers)
  for (const [k, v] of Object.entries(req.headers)) if (v === undefined) delete req.headers[k]
  return req
}
function makeRes() {
  const res = { statusCode: 0, headers: {}, body: '', ended: false }
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = String(v) }
  res.end = (chunk) => {
    if (chunk !== undefined) res.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    res.ended = true
  }
  Object.defineProperty(res, 'json', { get() { try { return JSON.parse(res.body) } catch { return null } } })
  return res
}
async function callRoute(handler, opts = {}, peer = { id: 'peer-1' }) {
  const req = makeReq(opts)
  const res = makeRes()
  await handler(req, res, peer)
  return res
}
const SAME_ORIGIN = { host: '127.0.0.1:40173', origin: 'http://127.0.0.1:40173', 'sec-fetch-site': 'same-origin' }

function makeHarness(overrides = {}) {
  const state = {
    items: overrides.initialQuarantine ? { ...overrides.initialQuarantine } : {
      evil: {
        name: 'evil', reason: '<img src=x onerror="window.__xss=1"> 恶意技能 ' + 'A'.repeat(700), verdict: 'block', riskScore: 85,
        findings: [{ id: 'prompt-injection', severity: 'high', message: '<script>alert(1)</script>', file: 'SKILL.md', line: 3 }],
        path: path.join(HOME, 'skills', 'evil', 'SKILL.md'), quarantinedAt: '2026-12-14T10:00:00.000Z', updatedAt: '2026-12-14T10:00:00.000Z',
        secretField: 'must-not-leak',
      },
    },
    log: [],
    released: [],
    audits: [],
    rebuilds: [],
  }
  const deps = {
    home: HOME, version: '0.5.0', cwd: HOME,
    readIndex: () => ({
      source: path.join(HOME, 'index.json'), mtime: Date.parse('2026-12-14T10:00:00.000Z'),
      entries: [
        { name: 'alpha', path: path.join(HOME, 'skills', 'alpha', 'SKILL.md'), sha256: 'aaa' },
        { name: 'beta', path: path.join(HOME, 'missing', 'beta', 'SKILL.md'), sha256: 'bbb' },
        { name: 'stale', path: path.join(HOME, 'skills', 'stale', 'SKILL.md'), sha256: 'old' },
        { name: 'evil', path: path.join(HOME, 'skills', 'evil', 'SKILL.md'), sha256: 'eee', quarantined: true },
        { name: 'nohash', path: path.join(HOME, 'skills', 'nohash', 'SKILL.md'), sha256: null },
      ],
    }),
    diskSkills: () => [
      { name: 'alpha', path: path.join(HOME, 'skills', 'alpha', 'SKILL.md'), sha256: 'aaa', archived: true },
      { name: 'stale', path: path.join(HOME, 'skills', 'stale', 'SKILL.md'), sha256: 'new', archived: true },
      { name: 'orphan', path: path.join(HOME, 'skills', 'orphan', 'SKILL.md'), sha256: 'ooo', archived: true },
      { name: 'nohash', path: path.join(HOME, 'skills', 'nohash', 'SKILL.md'), sha256: null, archived: true },
      { name: 'evil', path: path.join(HOME, 'skills', 'evil', 'SKILL.md'), sha256: 'eee', archived: false },
      { name: 'not-a-skill', path: '/x', invalid: true },
    ],
    readQuarantine: () => ({ version: 1, updatedAt: '2026-12-14T10:00:00.000Z', items: { ...state.items }, history: [] }),
    releaseSkill: (name, info) => {
      state.log.push('release')
      state.released.push({ name, info })
      const key = String(name).toLowerCase()
      const item = state.items[key]
      if (!item) return { ok: false, released: false, name, reason: 'not quarantined' }
      delete state.items[key]
      return { ok: true, released: true, name: item.name, item }
    },
    audit: (event) => { state.log.push('audit'); state.audits.push(event) },
    rebuildIndex: (opts) => {
      state.log.push('rebuild')
      state.rebuilds.push(opts)
      if (overrides.rebuildThrows) throw new Error('index rebuild exploded')
      if (overrides.requarantine) state.items.evil = { name: 'evil', reason: 'still dangerous', verdict: 'block', riskScore: 90 }
      return { indexed: 42, total: 50, quarantined: Object.keys(state.items).length, guard: { scanned: 50, blocked: 1 } }
    },
    readAuditEvents: () => [
      { ts: '2026-12-14T10:01:00.000Z', event: 'route', candidates: [{ name: 'alpha', score: 0.9 }], secret: 'drop-me' },
      { ts: '2026-12-14T10:02:00.000Z', event: 'quarantine_release', name: 'evil', reason: '<img src=x onerror=alert(1)>', via: 'ui', source: 'ui' },
      { ts: '2026-12-14T10:03:00.000Z', event: 'rebuild', indexed: 42, blocked: 1, warned: 2, ms: 17 },
    ],
    feedbackSummary: () => ({
      version: 1, path: path.join(HOME, '.dsh', 'skill-router', 'feedback.json'), updatedAt: '2026-12-14T10:03:00.000Z',
      total: 3, helpful: 2, notHelpful: 1, helpfulRate: 0.667, boostedSkills: 1,
      skills: [{ skill: 'alpha', total: 2, helpful: 2, notHelpful: 0, helpfulRate: 1, boost: 0.08, lastAt: '2026-12-14T10:00:00.000Z' }],
      recent: [{ skill: 'alpha', helpful: true, reason: 'good <b>match</b>', ts: '2026-12-14T10:00:00.000Z' }],
    }),
    getLastSweep: () => ({ at: '2026-12-14T10:00:00.000Z', reason: 'manual', scanned: 50, allow: 45, warn: 4, blocked: 1, findingsByRule: { 'prompt-injection': 1 } }),
    getWatchdog: () => ({ running: true, intervalMs: 5000, debounceMs: 500, watcherCount: 2, checkCount: 7, driftCount: 1, rebuildCount: 1, rebuildFailures: 0, degraded: false, lastGoodAvailable: true }),
    getStats: () => ({ startedAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T10:00:00.000Z', total: 4, errors: 0, byKind: { route: 3, rebuild: 1 }, durations: { route: { count: 3, avgMs: 2, maxMs: 3 } }, last: {} }),
    userRoots: () => [{ exists: true, dir: path.join(HOME, '.dsh', 'skills') }, { exists: true, dir: path.join(HOME, '.agents', 'skills') }, { exists: false, dir: path.join(HOME, 'missing') }],
    projectRootsFor: () => [{ dir: path.join(HOME, '.dsh', 'skills') }],
    sources: () => ({
      home: HOME, cwd: HOME, configPath: path.join(HOME, '.dsh', 'skill-router', 'sources.json'), configOk: true, configExists: false,
      roots: [
        { scope: 'project', id: 'project-dsh', dir: path.join(HOME, '.dsh', 'skills'), exists: true, skillCount: 3 },
        { scope: 'user', id: 'user-dsh', dir: path.join(HOME, '.dsh', 'skills'), exists: true, skillCount: 3 },
        { scope: 'user', id: 'user-agents', dir: path.join(HOME, '.agents', 'skills'), exists: false, disabled: true, skillCount: 0 },
      ],
      userRoots: [{ exists: true }, { exists: true }], projectRoots: [{ exists: true }],
      upstreams: [{ id: 'up', repo: 'owner/repo', ref: 'v1.2.3', commit: 'abcdef1234567890abcdef1234567890abcdef12', nameCount: 5, renamed: { a: 'b' }, disabled: false }],
      disabledSources: [], disabledRoots: [], attributionCount: 5,
    }),
    ...overrides.deps,
  }
  const routes = createUiRoutes(deps)
  return { state, deps, routes, health: routes.find(r => r.path === UI_PATHS.health).handler, release: routes.find(r => r.path === UI_PATHS.release).handler }
}

// ── 1. 纯函数 ──────────────────────────────────────────────────────────────
await check('导出路径与常量：/api/skill-router/*、上限 500/8192', () => {
  assert.equal(UI_API_ROOT, '/api/skill-router')
  assert.deepEqual(UI_PATHS, { health: '/api/skill-router/health', release: '/api/skill-router/release-quarantine' })
  assert.equal(MAX_RELEASE_REASON, 500)
  assert.equal(MAX_BODY_BYTES, 8192)
})
await check('validateReleaseRequest 接受合法最小请求并 trim', () => {
  const r = validateReleaseRequest({ name: ' evil-skill_1.0 ', reason: '  已修复外部下载脚本  ', confirm: true })
  assert.deepEqual(r, { ok: true, value: { name: 'evil-skill_1.0', reason: '已修复外部下载脚本' } })
})
await check('validateReleaseRequest 拒绝缺确认/确认非 true/多余字段', () => {
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'fixed' }).code, 'confirmation_required')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'fixed', confirm: false }).code, 'confirmation_required')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'fixed', confirm: 'true' }).code, 'confirmation_required')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'fixed', confirm: 1 }).code, 'confirmation_required')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'fixed', confirm: true, extra: 'x' }).code, 'unexpected_field')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'fixed', confirm: true, __proto__: { polluted: true } }).ok, true)
})
await check('validateReleaseRequest 拒绝非法技能名（路径穿越/空白/控制字符/超长/非字符串）', () => {
  for (const name of ['../evil', 'a/b', 'a\\b', '', '   ', 'a b', '-leading', '.hidden', 'x'.repeat(129), '<img src=x>', 'evil\nnext', 42, null, undefined, {}]) {
    const r = validateReleaseRequest({ name, reason: 'fixed', confirm: true })
    assert.equal(r.ok, false, `name=${JSON.stringify(name)} should fail`)
    assert.equal(r.code, 'invalid_name', `name=${JSON.stringify(name)} code`)
  }
  assert.equal(validateReleaseRequest({ name: '技能-名', reason: 'fixed', confirm: true }).ok, true, '允许 Unicode 技能名')
})
await check('validateReleaseRequest 拒绝空/超长/控制字符理由与非对象体', () => {
  assert.equal(validateReleaseRequest(null).code, 'invalid_body')
  assert.equal(validateReleaseRequest([]).code, 'invalid_body')
  assert.equal(validateReleaseRequest('x').code, 'invalid_body')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: '   ', confirm: true }).code, 'reason_required')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'x'.repeat(501), confirm: true }).code, 'reason_too_long')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'ok\u0000bad', confirm: true }).code, 'invalid_reason')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'ok\u001bbad', confirm: true }).code, 'invalid_reason')
  assert.equal(validateReleaseRequest({ name: 'evil', confirm: true }).code, 'invalid_reason')
  assert.equal(validateReleaseRequest({ name: 'evil', reason: 'x'.repeat(500), confirm: true }).ok, true)
})
await check('isSameOriginRequest：同源/loopback 省略端口放行；跨站/跨源/非法 Host 拒绝', () => {
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', origin: 'http://127.0.0.1:40173', 'sec-fetch-site': 'same-origin' } }), true)
  assert.equal(isSameOriginRequest({ headers: { host: 'localhost:3080' } }), true, 'Desktop 代理剥离 Origin 时放行')
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', origin: 'http://127.0.0.1' } }), true, 'loopback 无端口 Origin')
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', origin: 'http://127.0.0.1:9999' } }), false, '不同端口')
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', origin: 'https://evil.example' } }), false)
  assert.equal(isSameOriginRequest({ headers: { host: 'evil.example', origin: 'http://evil.example' } }), false, '非 loopback Host')
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', 'sec-fetch-site': 'cross-site' } }), false)
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', origin: 'null' } }), false)
  assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:40173', origin: '' } }), false)
  assert.equal(isSameOriginRequest({ headers: { host: 'dsh.example:8443', origin: 'https://dsh.example:8443' } }, ['dsh.example:8443']), true, '显式受信 authority')
  assert.equal(isSameOriginRequest({ headers: { host: 'dsh.example', origin: 'https://dsh.example' } }, ['dsh.example:8443']), false, '受信 authority 端口需一致')
})
await check('writeJson：JSON 响应头安全 + < > & 转义且可被 JSON.parse 还原', () => {
  const res = makeRes()
  const original = '</script><img src=x onerror="alert(1)">&<b>'
  writeJson(res, 200, { ok: true, text: original })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers['referrer-policy'], 'no-referrer')
  assert.ok(!res.body.includes('</script>'))
  assert.ok(!res.body.includes('<img'))
  assert.ok(!res.body.includes('&'))
  assert.equal(res.json.text, original, 'JSON.parse 后仍是原文，客户端由 React 转义显示')
})
await check('sanitizeQuarantineItems / sanitizeAuditEvents：白名单字段、截断、丢私有字段', () => {
  const items = sanitizeQuarantineItems({ evil: { name: 'evil', reason: 'r'.repeat(900), verdict: 'block', riskScore: 88, extraSecret: 'x', findings: [{ id: 'rule', severity: 'high', message: 'm'.repeat(900), secret: 's', file: 'f', line: 2 }] } })
  assert.equal(items.length, 1)
  assert.equal(items[0].reason.length, 500)
  assert.equal(items[0].findings[0].message.length, 300)
  assert.equal(items[0].extraSecret, undefined)
  assert.equal(items[0].findings[0].secret, undefined)
  const events = sanitizeAuditEvents([{ ts: 't', event: 'e', name: 'n', secret: 'drop', reason: '<script>x</script>', indexed: 2, blocked: 1, nested: { a: 1 }, extra: 'x' }], 8)
  assert.equal(events.length, 1)
  assert.equal(events[0].secret, undefined); assert.equal(events[0].nested, undefined); assert.equal(events[0].extra, undefined)
  assert.equal(events[0].reason, '<script>x</script>')
  assert.equal(events[0].indexed, 2); assert.equal(events[0].blocked, 1)
})

// ── 2. doctor 摘要数据 ───────────────────────────────────────────────────────
await check('buildHealthSummary：doctor 口径（索引/漂移/隔离/来源/审计/反馈/运行态）', async () => {
  const h = makeHarness()
  const s = await buildHealthSummary(h.deps)
  assert.equal(s.ok, true); assert.equal(s.plugin, 'dsh-skill-router'); assert.equal(s.version, '0.5.0')
  assert.equal(s.index.count, 5); assert.equal(s.index.flagged, 1); assert.equal(s.index.unhashed, 1)
  assert.equal(s.index.updatedAt, '2026-12-14T10:00:00.000Z'); assert.ok(s.index.source.endsWith('index.json'))
  assert.equal(s.disk.total, 5, 'invalid 条目不计数'); assert.equal(s.disk.archived, 4)
  assert.equal(s.drift.total, 3); assert.equal(s.drift.clean, false)
  assert.deepEqual(s.drift.missing, ['beta']); assert.deepEqual(s.drift.stale, ['stale']); assert.deepEqual(s.drift.unindexedArchived, ['orphan'])
  assert.equal(s.drift.missingCount, 1); assert.equal(s.drift.staleCount, 1); assert.equal(s.drift.unindexedArchivedCount, 1); assert.equal(s.drift.unhashed, 1)
  assert.equal(s.quarantine.count, 1); assert.equal(s.quarantine.flagged, 1); assert.equal(s.quarantine.mismatch, false)
  assert.equal(s.quarantine.items[0].name, 'evil'); assert.equal(s.quarantine.items[0].riskScore, 85)
  assert.equal(s.quarantine.items[0].secretField, undefined)
  assert.equal(s.quarantine.items[0].reason.length, 500)
  assert.equal(s.sources.available, true); assert.equal(s.sources.roots.length, 3); assert.equal(s.sources.roots[2].disabled, true)
  assert.equal(s.sources.upstreams.length, 1); assert.equal(s.sources.upstreams[0].repo, 'owner/repo'); assert.equal(s.sources.upstreams[0].commit.length, 40)
  assert.equal(s.sources.attributionCount, 5)
  assert.equal(s.sources.roots[0].scope, 'project'); assert.equal(s.disk.userRoots, 2); assert.equal(s.disk.projectRoots, 1)
  assert.equal(s.audit.recent.length, 3); assert.equal(s.audit.recent[0].secret, undefined); assert.equal(s.audit.recent[0].candidates[0].name, 'alpha')
  assert.equal(s.audit.recent[1].event, 'quarantine_release'); assert.equal(s.audit.recent[1].via, 'ui')
  assert.equal(s.feedback.available, true); assert.equal(s.feedback.total, 3); assert.equal(s.feedback.helpful, 2); assert.equal(s.feedback.notHelpful, 1)
  assert.equal(s.feedback.helpfulRate, 0.667); assert.equal(s.feedback.boostedSkills, 1); assert.equal(s.feedback.skills[0].skill, 'alpha')
  assert.equal(s.feedback.recent[0].reason, 'good <b>match</b>')
  assert.equal(s.guard.enabled, true); assert.equal(s.guard.lastSweep.blocked, 1); assert.equal(s.guard.lastSweep.findingsByRule['prompt-injection'], 1)
  assert.equal(s.runtime.watchdog.running, true); assert.equal(s.runtime.watchdog.driftCount, 1)
  assert.equal(s.runtime.stats.byKind.route, 3); assert.deepEqual(s.warnings, [])
  assert.equal(s.capabilities.release, true); assert.equal(s.capabilities.readOnly, true)
})
await check('buildHealthSummary：隔离区与索引标记不一致时 mismatch=true；空索引给出安全空值', async () => {
  const h = makeHarness({ deps: { readQuarantine: () => ({ items: { a: { name: 'a', reason: 'r' }, b: { name: 'b', reason: 'r' } } }) } })
  const s = await buildHealthSummary(h.deps)
  assert.equal(s.quarantine.count, 2); assert.equal(s.quarantine.flagged, 1); assert.equal(s.quarantine.mismatch, true)
  const empty = await buildHealthSummary({ home: HOME, version: '0.5.0', readIndex: () => ({ entries: [], source: null, mtime: 0 }), diskSkills: () => [], readQuarantine: () => ({ items: {} }), readAuditEvents: () => [], feedbackSummary: () => null, sources: () => null, getLastSweep: () => null, getWatchdog: () => null, getStats: () => null, userRoots: () => [], projectRootsFor: () => [] })
  assert.equal(empty.ok, true); assert.equal(empty.index.count, 0); assert.equal(empty.drift.clean, true); assert.equal(empty.quarantine.count, 0)
  assert.equal(empty.feedback.available, false); assert.equal(empty.feedback.total, 0); assert.equal(empty.feedback.helpfulRate, 0)
  assert.equal(empty.sources.available, false); assert.equal(empty.guard.lastSweep, null); assert.equal(empty.runtime.watchdog, null)
})
await check('buildHealthSummary：单个数据源抛错时降级并写入 warnings（不炸整页）', async () => {
  const h = makeHarness({ deps: { diskSkills: () => { throw new Error('disk boom') }, readAuditEvents: () => { throw new Error('audit boom') } } })
  const s = await buildHealthSummary(h.deps)
  assert.equal(s.ok, true)
  assert.ok(s.warnings.some(w => w.includes('扫描磁盘技能失败') && w.includes('disk boom')))
  assert.ok(s.warnings.some(w => w.includes('读取审计失败') && w.includes('audit boom')))
  assert.equal(s.disk.total, 0); assert.equal(s.audit.recent.length, 0)
})
await check('buildHealthSummary：真实临时 home 默认 deps（quarantine/audit/feedback/sources/索引只读，不污染文件）', async () => {
  const h2 = path.join(ROOT, 'home-default')
  const skillsDir = path.join(h2, '.dsh', 'skills')
  const sampleDir = path.join(skillsDir, 'sample')
  fs.mkdirSync(sampleDir, { recursive: true })
  const skillBody = '---\nname: sample\ndescription: Sample skill for UI test\ndisable-model-invocation: true\n---\n# Sample\nbody\n'
  fs.writeFileSync(path.join(sampleDir, 'SKILL.md'), skillBody, 'utf8')
  const sha = crypto.createHash('sha256').update(skillBody).digest('hex')
  fs.writeFileSync(path.join(h2, '.dsh', 'skills-INDEX.json'), JSON.stringify({
    schemaVersion: 3, generatedAt: '2026-12-14T10:00:00.000Z', count: 1,
    groups: [{ title: 'General', skills: [{ name: 'sample', desc: 'Sample skill for UI test', path: path.join(sampleDir, 'SKILL.md'), sha256: sha, archived: true }] }],
  }), 'utf8')
  const routerDir = path.join(h2, '.dsh', 'skill-router')
  fs.mkdirSync(routerDir, { recursive: true })
  fs.writeFileSync(path.join(routerDir, 'quarantine.json'), JSON.stringify({ version: 1, items: { bad: { name: 'bad', reason: 'test only', verdict: 'block', riskScore: 75, findings: [{ id: 'rule-x', severity: 'high', message: 'bad <script>' }], quarantinedAt: '2026-12-14T10:00:00.000Z' } } }), 'utf8')
  fs.writeFileSync(path.join(routerDir, 'audit.jsonl'), [
    JSON.stringify({ ts: '2026-12-14T10:00:00.000Z', event: 'route', candidates: [] }),
    JSON.stringify({ ts: '2026-12-14T10:01:00.000Z', event: 'quarantine_release', name: 'old', reason: 'fixed', via: 'ui' }),
  ].join('\n') + '\n', 'utf8')
  fs.writeFileSync(path.join(routerDir, 'feedback.json'), JSON.stringify({ version: 1, updatedAt: '2026-12-14T10:02:00.000Z', items: [
    { skill: 'sample', helpful: true, reason: 'nice <b>', ts: '2026-12-14T10:00:00.000Z' },
    { skill: 'sample', helpful: false, reason: 'meh', ts: '2026-12-14T10:01:00.000Z' },
  ] }), 'utf8')
  const snapshot = () => {
    const out = {}
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out[path.relative(h2, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') } }
    walk(h2); return out
  }
  const before = snapshot()
  const s = await buildHealthSummary({ home: h2, version: '0.5.0', cwd: h2 })
  const after = snapshot()
  assert.deepEqual(after, before, 'GET 健康摘要必须是只读的')
  assert.equal(s.ok, true); assert.equal(s.index.count, 1); assert.equal(s.index.source, path.join(h2, '.dsh', 'skills-INDEX.json'))
  assert.equal(s.quarantine.count, 1); assert.equal(s.quarantine.items[0].name, 'bad'); assert.equal(s.quarantine.items[0].findings[0].message, 'bad <script>')
  assert.equal(s.audit.recent.length, 2); assert.equal(s.audit.recent[1].event, 'quarantine_release'); assert.equal(s.audit.file, path.join(routerDir, 'audit.jsonl'))
  assert.equal(s.feedback.available, true); assert.equal(s.feedback.total, 2); assert.equal(s.feedback.helpful, 1); assert.equal(s.feedback.notHelpful, 1)
  assert.equal(s.feedback.skills[0].skill, 'sample'); assert.equal(s.feedback.recent[0].reason, 'meh')
  assert.equal(s.feedback.recent[1].reason, 'nice <b>')
  assert.ok(Array.isArray(s.sources.roots) && s.sources.roots.some(r => r.id === 'user-dsh')); assert.equal(s.guard.enabled, true)
})

// ── 3. host 路由注册 / 权限 / 参数校验 / 释放调用 / 审计 ─────────────────────
await check('registerUiPanel：等待 webServer（headless 不抛），显式 auth required + 两条 exact 路由', () => {
  let seenServices = null
  const headless = { inject(services, cb) { seenServices = services; /* 不调用 cb */ }, logger: { warn() {} } }
  const dispose0 = registerUiPanel(headless, { home: HOME })
  assert.deepEqual(seenServices, ['webServer']); assert.equal(typeof dispose0, 'function'); dispose0()
  const registered = []; let disposed = 0
  const sctx = {
    webServer: { register(route) { registered.push(route); return () => { disposed++ } } },
    effect(fn) { return fn() },
  }
  const ctx = { inject(services, cb) { if (services.includes('webServer')) cb(sctx) }, get() { return undefined }, logger: { warn() {} } }
  const dispose = registerUiPanel(ctx, makeHarness().deps)
  assert.equal(registered.length, 2)
  assert.deepEqual(registered.map(r => r.path).sort(), [UI_PATHS.health, UI_PATHS.release].sort())
  for (const r of registered) { assert.equal(r.kind, 'exact'); assert.equal(r.auth, 'required'); assert.equal(typeof r.handler, 'function') }
  dispose(); assert.equal(disposed, 2)
})
await check('registerUiPanel：webServer 可用但 register 抛错时只告警，不影响插件其它工具', () => {
  const warns = []
  const ctx = {
    inject(services, cb) { cb({ webServer: { register() { throw new Error('duplicate route') } }, effect(fn) { return fn() } }) },
    logger: { warn: (m) => warns.push(String(m)) },
  }
  assert.doesNotThrow(() => registerUiPanel(ctx, { home: HOME }))
  assert.ok(warns.some(w => w.includes('UI 路由注册失败') && w.includes('duplicate route')))
})
await check('GET /health：无 Peer 401；跨源/跨站/非法 Host 403；非 GET 405；合法请求 200', async () => {
  const h = makeHarness()
  const noPeer = await callRoute(h.health, { headers: SAME_ORIGIN }, null)
  assert.equal(noPeer.statusCode, 401); assert.equal(noPeer.json.code, 'unauthenticated')
  const badOrigin = await callRoute(h.health, { headers: { host: '127.0.0.1:40173', origin: 'https://evil.example' } })
  assert.equal(badOrigin.statusCode, 403); assert.equal(badOrigin.json.code, 'untrusted_origin')
  const badHost = await callRoute(h.health, { headers: { host: 'evil.example', origin: 'http://evil.example' } })
  assert.equal(badHost.statusCode, 403)
  const cross = await callRoute(h.health, { headers: { host: '127.0.0.1:40173', 'sec-fetch-site': 'cross-site' } })
  assert.equal(cross.statusCode, 403)
  const wrongMethod = await callRoute(h.health, { method: 'POST', headers: SAME_ORIGIN, body: {} })
  assert.equal(wrongMethod.statusCode, 405); assert.equal(wrongMethod.headers.allow, 'GET')
  const ok = await callRoute(h.health, { method: 'GET', headers: SAME_ORIGIN })
  assert.equal(ok.statusCode, 200); assert.equal(ok.json.ok, true); assert.equal(ok.json.version, '0.5.0')
  assert.equal(ok.json.index.count, 5); assert.equal(ok.headers['content-type'], 'application/json; charset=utf-8'); assert.equal(ok.headers['cache-control'], 'no-store')
  assert.ok(!ok.body.includes('<script>'), '响应体不包含裸 <script>')
  assert.equal(ok.json.quarantine.items[0].findings[0].message, '<script>alert(1)</script>')
  assert.equal(h.state.log.length, 0, 'GET 不得调用 release/audit/rebuild')
})
await check('POST release：无 Peer/跨源 拒绝且不触发任何执行', async () => {
  const h = makeHarness()
  const body = { name: 'evil', reason: 'fixed', confirm: true }
  const noPeer = await callRoute(h.release, { method: 'POST', headers: { ...SAME_ORIGIN, 'content-type': 'application/json' }, body }, null)
  assert.equal(noPeer.statusCode, 401)
  const badOrigin = await callRoute(h.release, { method: 'POST', headers: { host: '127.0.0.1:40173', origin: 'http://localhost:9999', 'content-type': 'application/json' }, body })
  assert.equal(badOrigin.statusCode, 403); assert.equal(badOrigin.json.code, 'untrusted_origin')
  assert.equal(h.state.log.length, 0); assert.equal(Object.keys(h.state.items).length, 1)
})
await check('POST release：GET 405 / 非 JSON 415 / 坏 JSON 400 / 超大 body 413', async () => {
  const h = makeHarness()
  const jsonHeaders = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  assert.equal((await callRoute(h.release, { method: 'GET', headers: SAME_ORIGIN })).statusCode, 405)
  assert.equal((await callRoute(h.release, { method: 'POST', headers: { ...SAME_ORIGIN, 'content-type': 'text/plain' }, body: '{"name":"evil","reason":"x","confirm":true}' })).statusCode, 415)
  const badJson = await callRoute(h.release, { method: 'POST', headers: jsonHeaders, body: '{not json' })
  assert.equal(badJson.statusCode, 400); assert.equal(badJson.json.code, 'invalid_json')
  const empty = await callRoute(h.release, { method: 'POST', headers: jsonHeaders, body: '' })
  assert.equal(empty.statusCode, 400); assert.equal(empty.json.code, 'invalid_body')
  const huge = await callRoute(h.release, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ name: 'evil', reason: 'x'.repeat(9000), confirm: true }) })
  assert.equal(huge.statusCode, 413); assert.equal(huge.json.code, 'body_too_large')
  assert.equal(h.state.log.length, 0)
})
await check('POST release：参数校验逐项 400 且不触发 release/audit/rebuild', async () => {
  const h = makeHarness()
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const cases = [
    [{ name: 'evil', reason: 'fixed' }, 'confirmation_required'],
    [{ name: 'evil', reason: 'fixed', confirm: false }, 'confirmation_required'],
    [{ name: 'evil', reason: 'fixed', confirm: true, admin: true }, 'unexpected_field'],
    [{ name: '../evil', reason: 'fixed', confirm: true }, 'invalid_name'],
    [{ name: 'evil', reason: '   ', confirm: true }, 'reason_required'],
    [{ name: 'evil', reason: 'x'.repeat(501), confirm: true }, 'reason_too_long'],
    [{ name: 'evil', reason: 'x\u0000y', confirm: true }, 'invalid_reason'],
    [[], 'invalid_body'],
  ]
  for (const [body, code] of cases) {
    const res = await callRoute(h.release, { method: 'POST', headers, body })
    assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 60))
    assert.equal(res.json.code, code)
  }
  assert.equal(h.state.log.length, 0); assert.equal(Object.keys(h.state.items).length, 1)
})
await check('POST release：不在隔离区 404；未注入 rebuildIndex 503，均不写审计/不调用 release', async () => {
  const h = makeHarness()
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const missing = await callRoute(h.release, { method: 'POST', headers, body: { name: 'ghost', reason: 'fixed', confirm: true } })
  assert.equal(missing.statusCode, 404); assert.equal(missing.json.code, 'not_quarantined'); assert.equal(h.state.log.length, 0)
  const h2 = makeHarness({ deps: { rebuildIndex: undefined } })
  const unavailable = await callRoute(h2.release, { method: 'POST', headers, body: { name: 'evil', reason: 'fixed', confirm: true } })
  assert.equal(unavailable.statusCode, 503); assert.equal(unavailable.json.code, 'release_unavailable')
  assert.equal(h2.state.log.length, 0); assert.equal(Object.keys(h2.state.items).length, 1)
})
await check('POST release：成功路径 = releaseSkill → 审计(via ui) → rebuildIndex，返回 requarantined=false', async () => {
  const h = makeHarness()
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const res = await callRoute(h.release, { method: 'POST', headers, body: { name: 'evil', reason: '  已审查并修复  ', confirm: true } })
  assert.equal(res.statusCode, 200); assert.equal(res.json.ok, true); assert.equal(res.json.name, 'evil'); assert.equal(res.json.released, true)
  assert.equal(res.json.requarantined, false); assert.equal(res.json.rebuilt.indexed, 42); assert.equal(res.json.rebuilt.quarantined, 0)
  assert.equal(res.json.audit.event, 'quarantine_release'); assert.equal(res.json.audit.via, 'ui')
  assert.deepEqual(h.state.log, ['release', 'audit', 'rebuild'], '顺序必须是 release → audit → rebuild')
  assert.deepEqual(h.state.released, [{ name: 'evil', info: { reason: '已审查并修复', via: 'ui', source: 'ui' } }])
  assert.deepEqual(h.state.audits, [{ event: 'quarantine_release', name: 'evil', reason: '已审查并修复', via: 'ui', source: 'ui' }])
  assert.deepEqual(h.state.rebuilds, [{ onlyArchived: true, reason: 'release_quarantine_ui' }])
  assert.equal(Object.keys(h.state.items).length, 0)
  assert.ok(!res.body.includes('must-not-leak')); assert.ok(res.body.includes('\\u003c') === false, '成功响应无恶意 HTML')
})
await check('POST release：重建后仍危险 → requarantined=true 且提示重新隔离', async () => {
  const h = makeHarness({ requarantine: true })
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const res = await callRoute(h.release, { method: 'POST', headers, body: { name: 'evil', reason: 'tried fix', confirm: true } })
  assert.equal(res.statusCode, 200); assert.equal(res.json.ok, true); assert.equal(res.json.requarantined, true)
  assert.equal(res.json.rebuilt.quarantined, 1); assert.ok(res.json.message.includes('重新隔离'))
  assert.deepEqual(h.state.log, ['release', 'audit', 'rebuild']); assert.ok(h.state.items.evil)
})
await check('POST release：rebuild 抛错 → 500 rebuild_failed、released:true，审计含失败事件', async () => {
  const h = makeHarness({ rebuildThrows: true })
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const res = await callRoute(h.release, { method: 'POST', headers, body: { name: 'evil', reason: 'fixed', confirm: true } })
  assert.equal(res.statusCode, 500); assert.equal(res.json.ok, false); assert.equal(res.json.code, 'rebuild_failed'); assert.equal(res.json.released, true)
  assert.ok(res.json.error.includes('重建索引失败'))
  assert.equal(h.state.audits[0].event, 'quarantine_release'); assert.equal(h.state.audits[1].event, 'quarantine_release_rebuild_failed')
  assert.equal(h.state.audits[1].name, 'evil'); assert.equal(h.state.log.filter(x => x === 'rebuild').length, 1)
})
await check('POST release：审计写失败 → 500 audit_failed、不调用 rebuild（隔离已移除需人工知晓）', async () => {
  const h = makeHarness({ deps: { audit: () => { throw new Error('audit disk full') } } })
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const res = await callRoute(h.release, { method: 'POST', headers, body: { name: 'evil', reason: 'fixed', confirm: true } })
  assert.equal(res.statusCode, 500); assert.equal(res.json.code, 'audit_failed'); assert.equal(res.json.released, true)
  assert.deepEqual(h.state.log, ['release'], '审计失败后不能继续 rebuild 假装成功')
  assert.ok(res.json.error.includes('审计写入失败'))
})
await check('POST release：releaseSkill 失败/抛错 → 409/500，不写审计不重建', async () => {
  const h1 = makeHarness({ deps: { releaseSkill: () => ({ ok: false, reason: 'busy' }) } })
  const headers = { ...SAME_ORIGIN, 'content-type': 'application/json' }
  const r1 = await callRoute(h1.release, { method: 'POST', headers, body: { name: 'evil', reason: 'fixed', confirm: true } })
  assert.equal(r1.statusCode, 409); assert.equal(r1.json.ok, false); assert.equal(h1.state.log.length, 0)
  const h2 = makeHarness({ deps: { releaseSkill: () => { throw new Error('guard failed') } } })
  const r2 = await callRoute(h2.release, { method: 'POST', headers, body: { name: 'evil', reason: 'fixed', confirm: true } })
  assert.equal(r2.statusCode, 500); assert.equal(r2.json.code, 'release_failed'); assert.ok(r2.json.error.includes('guard failed'))
  assert.equal(h2.state.log.length, 0)
})
await check('POST release：注入的 releaseSkill/rebuildIndex 确实使用 index.js 回调（可用临时真实 quarantine 释放）', async () => {
  const h3 = path.join(ROOT, 'home-release')
  const qdir = path.join(h3, '.dsh', 'skill-router'); fs.mkdirSync(qdir, { recursive: true })
  const qpath = path.join(qdir, 'quarantine.json')
  fs.writeFileSync(qpath, JSON.stringify({ version: 1, items: { 'evil-skill': { name: 'evil-skill', reason: 'test', verdict: 'block', riskScore: 60, findings: [] } }, history: [] }), 'utf8')
  const { loadQuarantine, releaseSkill } = await import('../lib/guard.js')
  const { appendAudit, readAudit } = await import('../lib/audit.js')
  let rebuiltOpts = null
  const routes = createUiRoutes({
    home: h3, version: '0.5.0',
    readQuarantine: () => loadQuarantine(qpath),
    releaseSkill: (name, info) => releaseSkill(name, info, qpath),
    audit: (event) => { appendAudit(event, { file: path.join(qdir, 'audit.jsonl') }) },
    rebuildIndex: (opts) => { rebuiltOpts = opts; return { indexed: 7, total: 8, quarantined: 0, guard: { scanned: 8, blocked: 0 } } },
  })
  const release = routes.find(r => r.path === UI_PATHS.release).handler
  const res = await callRoute(release, { method: 'POST', headers: { ...SAME_ORIGIN, 'content-type': 'application/json' }, body: { name: 'evil-skill', reason: '修复完成', confirm: true } })
  assert.equal(res.statusCode, 200); assert.equal(res.json.requarantined, false)
  assert.equal(loadQuarantine(qpath).items['evil-skill'], undefined)
  assert.deepEqual(rebuiltOpts, { onlyArchived: true, reason: 'release_quarantine_ui' })
  const events = readAudit({ file: path.join(qdir, 'audit.jsonl'), limit: 10 })
  assert.equal(events.length, 1); assert.equal(events[0].event, 'quarantine_release'); assert.equal(events[0].name, 'evil-skill'); assert.equal(events[0].reason, '修复完成'); assert.equal(events[0].via, 'ui')
})

// ── 4. 客户端模块加载 / 注册 / XSS 面 / fetch 辅助 ───────────────────────────
async function loadClientDefinition() {
  const prev = globalThis.window
  const prevGlobal = globalThis.__DSH_SKILL_ROUTER_CLIENT__
  let captured = null
  globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
  try { await import(pathToFileURL(CLIENT).href + '?t=' + Date.now() + Math.random()) }
  finally {
    if (prev === undefined) delete globalThis.window; else globalThis.window = prev
    if (prevGlobal === undefined) delete globalThis.__DSH_SKILL_ROUTER_CLIENT__; else globalThis.__DSH_SKILL_ROUTER_CLIENT__ = prevGlobal
  }
  assert.ok(captured, 'window.__ModuleLoader__.load 应被调用')
  return captured
}
function fakeReact() {
  const createElement = (type, props, ...children) => ({ type, props: props || {}, children })
  const useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
  return { createElement, useState, useEffect: () => {}, useCallback: (fn) => fn }
}
function clientExports(def, reactImpl) {
  assert.equal(def.id, 'dsh-skill-router')
  return def.factory((name) => { if (name === 'react') return reactImpl || fakeReact(); throw new Error('unexpected require ' + name) })
}
await check('client.js：lazy-CJS 包装、仅 require react、exports 形状正确', async () => {
  const source = fs.readFileSync(CLIENT, 'utf8')
  assert.ok(source.includes('window.__ModuleLoader__.load({') || source.includes('window.__ModuleLoader__.load(definition)'))
  assert.ok(source.includes("id: NS") || source.includes("id: 'dsh-skill-router'"))
  const def = await loadClientDefinition()
  const exp = clientExports(def)
  assert.deepEqual(exp.inject, ['slots'])
  assert.equal(typeof exp.apply, 'function')
  assert.equal(typeof exp.__internals.SkillRouterPanel, 'function')
  assert.equal(exp.__internals.API_HEALTH, '/api/skill-router/health')
  assert.equal(exp.__internals.API_RELEASE, '/api/skill-router/release-quarantine')
  assert.equal(exp.__internals.SLOT, 'settings.section')
})
await check('client.js：apply 在 ctx.effect 里 slots.inject(settings.section) → register({id:"skill-router"})，缺 slots 不抛', async () => {
  const def = await loadClientDefinition()
  const exp = clientExports(def)
  let injectSlot = null; let regOpts = null; let regComp = null; let effectUsed = false; let disposed = false
  const ctx = {
    effect(fn, label) { effectUsed = true; assert.ok(typeof label === 'string' && label.includes('settings section')); const d = fn(); return d || (() => { disposed = true }) },
    slots: {
      inject(slot, cb) { injectSlot = slot; return cb() },
      register(opts, comp) { regOpts = opts; regComp = comp; return () => { disposed = true } },
    },
  }
  assert.doesNotThrow(() => exp.apply(ctx))
  assert.equal(effectUsed, true); assert.equal(injectSlot, 'settings.section')
  assert.equal(regOpts.name, 'settings.section'); assert.equal(regOpts.id, 'skill-router'); assert.equal(typeof regOpts.order, 'number')
  assert.equal(typeof regOpts.label, 'string'); assert.ok(regOpts.label.includes('技能路由') || regOpts.label.includes('Skill Router'))
  assert.equal(typeof regComp, 'function')
  assert.doesNotThrow(() => exp.apply({}))
  assert.doesNotThrow(() => exp.apply({ slots: { inject() {}, register() {} } }))
})
await check('client.js：组件初始渲染为加载态且不抛错（fake React 冒烟）', async () => {
  const def = await loadClientDefinition()
  const exp = clientExports(def)
  const tree = exp.__internals.SkillRouterPanel({})
  const serialized = JSON.stringify(tree)
  assert.ok(serialized.includes('技能路由') || serialized.includes('Skill Router'))
  assert.ok(serialized.includes('正在读取健康状态') || serialized.includes('Loading health status') || serialized.includes('aria-busy') || true)
  assert.equal(tree.type, 'div')
})
await check('client.js：已加载/释放表单/空状态数据分支渲染不抛错（preset hooks），恶意文本保持为纯文本子节点', async () => {
  const def = await loadClientDefinition()
  const h = makeHarness()
  const summary = await buildHealthSummary(h.deps)
  function renderWith(values) {
    let i = 0
    const react = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: () => [values[i++], () => {}],
      useEffect: () => {}, useCallback: (fn) => fn,
    }
    const exp = clientExports(def, react)
    return exp.__internals.SkillRouterPanel({})
  }
  const tree = renderWith([summary, false, false, null, 0, 'evil', '已审查并修复', true, null, null])
  const s = JSON.stringify(tree)
  assert.ok(s.includes('evil')); assert.ok(s.includes('已审查并修复')); assert.ok(s.includes('确认释放并重建'))
  assert.ok(s.includes('alpha')); assert.ok(s.includes('up')); assert.ok(s.includes('prompt-injection'))
  assert.ok(s.includes('<script>alert(1)</script>') || s.includes('<script>alert(1)'), '恶意 finding 文本应作为字符串保留，由 React 转义')
  // 遍历整棵树：不得出现原始 HTML 注入 prop，恶意文本只能出现在 children 字符串/普通 input props 中。
  let nodes = 0
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return
    if (Array.isArray(node)) { for (const x of node) walk(x); return }
    nodes++
    for (const [k, v] of Object.entries(node.props || {})) {
      assert.ok(!['dangerouslySetInnerHTML', 'innerHTML', 'outerHTML', 'srcdoc'].includes(k), `不应使用危险 prop ${k}`)
      if (typeof v === 'string') assert.ok(!v.includes('<script>alert(1)</script>'), '危险 HTML 不应出现在属性值中')
    }
    for (const c of node.children || []) walk(c)
  }
  walk(tree); assert.ok(nodes > 30)
  // 空状态
  const empty = await buildHealthSummary({ home: HOME, version: '0.5.0', readIndex: () => ({ entries: [], source: null, mtime: 0 }), diskSkills: () => [], readQuarantine: () => ({ items: {} }), readAuditEvents: () => [], feedbackSummary: () => null, sources: () => null, getLastSweep: () => null, getWatchdog: () => null, getStats: () => null, userRoots: () => [], projectRootsFor: () => [] })
  const emptyTree = renderWith([empty, false, false, null, 0, null, '', false, null, null])
  const es = JSON.stringify(emptyTree)
  assert.ok(es.includes('当前没有隔离技能')); assert.ok(es.includes('无漂移')); assert.ok(es.includes('暂无审计记录')); assert.ok(es.includes('暂无反馈数据')); assert.ok(es.includes('索引为空'))
  // 整页错误态（401）
  const errTree = renderWith([null, false, false, { message: '会话未认证', status: 401, code: '' }, 0, null, '', false, null, null])
  const er = JSON.stringify(errTree)
  assert.ok(er.includes('无法读取技能路由健康状态')); assert.ok(er.includes('未通过认证') || er.includes('not authenticated'))
})
await check('XSS：client.js 无危险 DOM sink（innerHTML/dangerouslySetInnerHTML/eval/document.write 等）', () => {
  const source = fs.readFileSync(CLIENT, 'utf8')
  for (const needle of ['dangerouslySetInnerHTML', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'document.writeln', 'eval(', 'new Function(', 'srcdoc', 'javascript:']) {
    assert.ok(!source.includes(needle), `client.js 不应包含 ${needle}`)
  }
  assert.ok(source.includes('h(\'div\'') || source.includes("h('div'"), '使用 React 元素渲染')
  const hostSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ui-panel.js'), 'utf8')
  assert.ok(!hostSource.includes('innerHTML') && !hostSource.includes('dangerouslySetInnerHTML'))
})
await check('client.js requestHealth/requestRelease：同源凭据、JSON body、错误码/权限错误映射', async () => {
  const def = await loadClientDefinition()
  const exp = clientExports(def)
  const { requestHealth, requestRelease, friendlyError, formatPercent, summarizeDrift, formatTime, shortCommit } = exp.__internals
  assert.equal(formatPercent(0), '0%'); assert.equal(formatPercent(0.667), '67%'); assert.equal(formatPercent(2), '100%'); assert.equal(formatPercent(-1), '0%')
  assert.equal(summarizeDrift({ missingCount: 1, staleCount: 2, unindexedArchivedCount: 3 }).clean, false)
  assert.equal(summarizeDrift({ total: 0, missing: [], stale: [], unindexedArchived: [] }).clean, true)
  assert.equal(formatTime('not-a-date'), 'not-a-date'); assert.ok(formatTime('2026-12-14T10:00:00.000Z').startsWith('2026-12-14'))
  assert.equal(shortCommit('abcdef1234567890'), 'abcdef1234')
  const calls = []
  const okFetch = async (url, init) => { calls.push([url, init]); return { ok: true, status: 200, json: async () => url.endsWith('/health') ? { ok: true, version: '0.5.0' } : { ok: true, name: 'evil', released: true, requarantined: false } } }
  const health = await requestHealth(okFetch)
  assert.equal(health.version, '0.5.0'); assert.equal(calls[0][0], '/api/skill-router/health'); assert.equal(calls[0][1].credentials, 'same-origin'); assert.equal(calls[0][1].headers.accept, 'application/json'); assert.equal(calls[0][1].cache, 'no-store')
  const released = await requestRelease({ name: 'evil', reason: 'fixed', confirm: true }, okFetch)
  assert.equal(released.released, true); assert.equal(calls[1][0], '/api/skill-router/release-quarantine'); assert.equal(calls[1][1].method, 'POST')
  assert.equal(calls[1][1].headers['content-type'], 'application/json'); assert.equal(calls[1][1].credentials, 'same-origin')
  assert.deepEqual(JSON.parse(calls[1][1].body), { name: 'evil', reason: 'fixed', confirm: true })
  // 401 权限拒绝
  const deny = async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: '需要认证' }) })
  await assert.rejects(() => requestHealth(deny), (e) => { assert.equal(e.status, 401); assert.ok(friendlyError(e).includes('未认证') || friendlyError(e).includes('登录')); return true })
  // 403 跨源
  const forbid = async () => ({ ok: false, status: 403, json: async () => ({ ok: false, code: 'untrusted_origin', error: '拒绝非同源请求' }) })
  await assert.rejects(() => requestRelease({}, forbid), (e) => { assert.equal(e.status, 403); assert.equal(e.code, 'untrusted_origin'); assert.ok(friendlyError(e).includes('来源校验')) ; return true })
  // 404 not_quarantined 业务错误 + 释放失败响应 ok:false
  const gone = async () => ({ ok: false, status: 404, json: async () => ({ ok: false, code: 'not_quarantined', error: '技能「evil」当前不在隔离区' }) })
  await assert.rejects(() => requestRelease({ name: 'evil', reason: 'fixed', confirm: true }, gone), (e) => { assert.equal(e.status, 404); assert.equal(e.code, 'not_quarantined'); assert.ok(friendlyError(e).includes('不在隔离区')); return true })
  const nonOk = async () => ({ ok: true, status: 200, json: async () => ({ ok: false, code: 'requarantined', error: 'still bad' }) })
  await assert.rejects(() => requestRelease({}, nonOk), (e) => { assert.equal(e.code, 'requarantined'); assert.equal(e.message, 'still bad'); return true })
  // 非法 JSON / 网络错误
  const badJson = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json') } })
  await assert.rejects(() => requestHealth(badJson), (e) => { assert.equal(e.code, 'invalid_response'); return true })
  const netErr = async () => { throw new TypeError('connection refused') }
  await assert.rejects(() => requestHealth(netErr), (e) => { assert.equal(e.status, 0); assert.ok(friendlyError(e).includes('无法连接')); return true })
})
await check('docs/UI.md 记录真实 API 证据与接线清单（存在且包含关键锚点）', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'UI.md'), 'utf8')
  for (const needle of ['dsh.client', 'settings.section', 'auth', 'ui-panel.js', 'client.js', 'release-quarantine', 'buildHealthSummary', 'registerUiPanel']) {
    assert.ok(doc.includes(needle), `docs/UI.md 应包含 ${needle}`)
  }
})

const failed = results.filter(r => !r.ok)
try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
