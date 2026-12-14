// 设置页「技能路由」健康面板 —— Host 半边：只读健康摘要 + 隔离释放控制。
//
// 真实 DSH 约定（0.3.0-rc.2 实证）：
//   - 宿主路由通过 ctx.webServer.register({ kind: 'exact', path, auth: 'required', handler }) 注册；
//     auth 默认即 required，由 Connection 的 Host/Origin + 浏览器凭据校验把门，handler 的第三个参数
//     是已认证的 Peer（packages/host/webserver/src/index.ts:117-125, 643）。
//   - 本插件位于 headless/CLI 时没有 webServer；registerUiPanel 用 ctx.inject(['webServer'], ...)
//     等它出现（与 dsh-vizro lib/host/index.js 同一模式），没有该服务时静默不注册。
//
// 写接口只有 POST /api/skill-router/release-quarantine：
//   必须已认证 + 同源（Host/Origin/sec-fetch-site 兜底）+ JSON + { name, reason, confirm: true } + 仅允许白名单字段。
//   执行顺序：releaseSkill → 审计（via: 'ui'）→ 用 index.js 注入的 rebuildIndex 重建（重新静态扫描，
//   高危内容会被再次隔离）→ 返回是否重新隔离。业务逻辑全部复用 index.js 的同一组回调，不另造一套。
import path from 'node:path'
import os from 'node:os'
import { loadQuarantine, releaseSkill as guardReleaseSkill } from './guard.js'
import { readAudit, appendAudit } from './audit.js'
import { listSources, resolveUserRoots, resolveProjectRoots } from './sources.js'
import { scanSkills } from './indexer.js'
import { loadIndex } from './search.js'

export const UI_API_ROOT = '/api/skill-router'
export const UI_PATHS = Object.freeze({
  health: `${UI_API_ROOT}/health`,
  release: `${UI_API_ROOT}/release-quarantine`,
})
export const UI_PLUGIN_ID = 'dsh-skill-router'
export const MAX_RELEASE_REASON = 500
export const MAX_BODY_BYTES = 8192
// 技能名：字母/数字开头，允许字母、数字、点、下划线、连字符，最长 128。真实归档索引 517 个名字均满足。
export const SKILL_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/
const BODY_FIELDS = new Set(['name', 'reason', 'confirm'])

function safeString(value, max = 500) {
  if (value === null || value === undefined) return ''
  let s
  try { s = typeof value === 'string' ? value : String(value) } catch { return '' }
  return s.length > max ? s.slice(0, max) : s
}

function safeNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function errorText(error) {
  return safeString(error?.message ?? error, 300)
}

function resolveHome(deps) {
  return path.resolve(safeString(deps?.home, 1024) || process.env.DSH_SKILL_ROUTER_HOME || os.homedir())
}

/** 把注入的 deps 补全为统一形状；索引/重建/审计等仍优先走调用方（index.js）的闭包。 */
export function createUiDeps(overrides = {}) {
  const o = overrides && typeof overrides === 'object' ? overrides : {}
  const home = resolveHome(o)
  const routerDir = path.join(home, '.dsh', 'skill-router')
  const paths = {
    home,
    routerDir,
    indexPath: path.join(home, '.dsh', 'skills-INDEX.json'),
    indexMdPath: path.join(home, '.dsh', 'skills-INDEX.md'),
    quarantinePath: path.join(routerDir, 'quarantine.json'),
    auditFile: path.join(routerDir, 'audit.jsonl'),
    configPath: path.join(routerDir, 'sources.json'),
  }
  const userRoots = typeof o.userRoots === 'function'
    ? o.userRoots
    : () => resolveUserRoots(home, { configPath: paths.configPath })
  const deps = {
    ...o,
    home,
    paths,
    version: safeString(o.version, 64) || '0.0.0',
    guardEnabled: o.guardEnabled !== false,
    userRoots,
    projectRootsFor: typeof o.projectRootsFor === 'function'
      ? o.projectRootsFor
      : (cwd) => resolveProjectRoots(cwd, home, { configPath: paths.configPath }),
    readIndex: typeof o.readIndex === 'function'
      ? o.readIndex
      : () => loadIndex({ indexJson: paths.indexPath, indexMd: paths.indexMdPath }),
    diskSkills: typeof o.diskSkills === 'function'
      ? o.diskSkills
      : () => scanSkills(userRoots()).filter(s => !s.invalid),
    readQuarantine: typeof o.readQuarantine === 'function'
      ? o.readQuarantine
      : () => loadQuarantine(paths.quarantinePath),
    releaseSkill: typeof o.releaseSkill === 'function'
      ? o.releaseSkill
      : (name, info) => guardReleaseSkill(name, info, paths.quarantinePath),
    rebuildIndex: typeof o.rebuildIndex === 'function' ? o.rebuildIndex : null,
    readAuditEvents: typeof o.readAuditEvents === 'function'
      ? o.readAuditEvents
      : (opts = {}) => readAudit({ file: paths.auditFile, limit: opts.limit ?? 20, includeRotated: opts.includeRotated === true }),
    feedbackSummary: typeof o.feedbackSummary === 'function' ? o.feedbackSummary : null,
    getLastSweep: typeof o.getLastSweep === 'function' ? o.getLastSweep : () => o.lastSweep ?? null,
    getWatchdog: typeof o.getWatchdog === 'function' ? o.getWatchdog : () => null,
    getStats: typeof o.getStats === 'function' ? o.getStats : () => null,
    cwd: typeof o.cwd === 'string' && o.cwd ? o.cwd : process.cwd(),
  }
  return deps
}

function readQuarantineDoc(deps) {
  try {
    const doc = deps.readQuarantine()
    if (doc && typeof doc === 'object' && doc.items && typeof doc.items === 'object' && !Array.isArray(doc.items)) return doc
  } catch { /* 损坏/不可读时按空隔离区展示，doctor 仍会提示 */ }
  return { version: 1, updatedAt: null, items: {}, history: [] }
}

function sanitizeFindings(findings) {
  if (!Array.isArray(findings)) return []
  return findings.slice(0, 12).map(f => ({
    id: safeString(f?.id ?? f?.rule ?? '', 80),
    severity: safeString(f?.severity ?? '', 32),
    category: safeString(f?.category ?? '', 48),
    message: safeString(f?.message ?? '', 300),
    file: safeString(f?.file ?? '', 300),
    line: Number.isFinite(f?.line) ? f.line : null,
    count: Number.isFinite(f?.count) ? f.count : null,
  }))
}

/** 隔离区条目清洗：只输出展示所需字段，字符串一律截断。所有值在客户端都按纯文本渲染。 */
export function sanitizeQuarantineItems(items) {
  const out = []
  for (const it of Object.values(items ?? {})) {
    if (!it || typeof it !== 'object') continue
    out.push({
      name: safeString(it.name, 128),
      reason: safeString(it.reason, 500),
      verdict: safeString(it.verdict, 32),
      riskScore: Number.isFinite(it.riskScore) ? it.riskScore : null,
      sha256: it.sha256 ? safeString(it.sha256, 64) : null,
      path: safeString(it.path, 500),
      quarantinedAt: safeString(it.quarantinedAt, 40),
      updatedAt: safeString(it.updatedAt, 40),
      findings: sanitizeFindings(it.findings),
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

/** 审计事件清洗：只保留白名单中的展示字段。 */
export function sanitizeAuditEvents(events, limit = 8) {
  if (!Array.isArray(events)) return []
  return events.slice(-limit).map(e => {
    if (!e || typeof e !== 'object') return { ts: '', event: 'event' }
    const row = { ts: safeString(e.ts, 40), event: safeString(e.event ?? e.kind ?? 'event', 64) }
    for (const key of ['name', 'source', 'reason', 'code', 'via', 'trust', 'error']) {
      if (e[key] !== undefined && e[key] !== null) row[key] = safeString(e[key], 300)
    }
    for (const key of ['indexed', 'blocked', 'warned', 'ms', 'riskScore', 'chars']) {
      if (Number.isFinite(e[key])) row[key] = e[key]
    }
    if (Array.isArray(e.candidates) && e.candidates.length) {
      row.candidates = e.candidates.slice(0, 6).map(c => ({
        name: safeString(c?.name, 128), score: Number.isFinite(c?.score) ? c.score : null,
      }))
    }
    return row
  })
}

function sanitizeLastSweep(s) {
  if (!s || typeof s !== 'object') return null
  const rules = {}
  if (s.findingsByRule && typeof s.findingsByRule === 'object') {
    for (const [k, v] of Object.entries(s.findingsByRule).slice(0, 12)) {
      if (Number.isFinite(v)) rules[safeString(k, 64)] = v
    }
  }
  return {
    at: safeString(s.at, 40), reason: safeString(s.reason, 64), scanned: safeNumber(s.scanned),
    allow: safeNumber(s.allow), warn: safeNumber(s.warn), blocked: safeNumber(s.blocked),
    skipped: s.skipped === true, findingsByRule: rules,
  }
}

function sanitizeWatchdog(w) {
  if (!w || typeof w !== 'object') return null
  return {
    running: w.running === true, intervalMs: safeNumber(w.intervalMs), debounceMs: safeNumber(w.debounceMs),
    watcherCount: safeNumber(w.watcherCount), checkCount: safeNumber(w.checkCount), driftCount: safeNumber(w.driftCount),
    rebuildCount: safeNumber(w.rebuildCount), rebuildFailures: safeNumber(w.rebuildFailures),
    degraded: w.degraded === true, lastError: w.lastError ? safeString(w.lastError, 300) : '',
    lastGoodAvailable: w.lastGoodAvailable === true,
  }
}

function sanitizeStats(st) {
  if (!st || typeof st !== 'object') return null
  return {
    startedAt: safeString(st.startedAt, 40), updatedAt: safeString(st.updatedAt, 40),
    total: safeNumber(st.total), errors: safeNumber(st.errors),
    byKind: st.byKind && typeof st.byKind === 'object' ? { ...st.byKind } : {},
    durations: st.durations && typeof st.durations === 'object' ? st.durations : {},
    last: st.last && typeof st.last === 'object' ? st.last : {},
  }
}

function sanitizeSources(raw) {
  if (!raw || typeof raw !== 'object') {
    return { available: false, configPath: '', configExists: false, configOk: true, configError: '', roots: [], upstreams: [], disabledSources: [], disabledRoots: [], attributionCount: 0 }
  }
  const roots = Array.isArray(raw.roots) ? raw.roots.slice(0, 40).map(r => ({
    scope: safeString(r?.scope, 16), id: safeString(r?.id, 128), dir: safeString(r?.dir, 500),
    exists: r?.exists !== false, disabled: r?.disabled === true, skillCount: safeNumber(r?.skillCount),
  })) : []
  const upstreams = Array.isArray(raw.upstreams) ? raw.upstreams.slice(0, 40).map(u => ({
    id: safeString(u?.id, 128), repo: safeString(u?.repo, 200), ref: u?.ref ? safeString(u.ref, 100) : null,
    commit: u?.commit ? safeString(u.commit, 64) : null, subdir: u?.subdir ? safeString(u.subdir, 200) : null,
    version: u?.version ? safeString(u.version, 64) : null, nameCount: safeNumber(u?.nameCount),
    disabled: u?.disabled === true,
  })) : []
  return {
    available: true,
    configPath: safeString(raw.configPath, 500), configExists: raw.configExists === true,
    configOk: raw.configOk !== false, configError: safeString(raw.configError, 300),
    roots, upstreams,
    disabledSources: Array.isArray(raw.disabledSources) ? raw.disabledSources.slice(0, 40).map(x => safeString(x, 128)) : [],
    disabledRoots: Array.isArray(raw.disabledRoots) ? raw.disabledRoots.slice(0, 40).map(x => safeString(x, 128)) : [],
    attributionCount: safeNumber(raw.attributionCount),
  }
}

function normalizeFeedback(raw) {
  const empty = { available: false, updatedAt: null, total: 0, helpful: 0, notHelpful: 0, helpfulRate: 0, boostedSkills: 0, skills: [], recent: [] }
  if (!raw || typeof raw !== 'object') return empty
  const total = safeNumber(raw.total)
  const helpful = safeNumber(raw.helpful)
  const notHelpful = safeNumber(raw.notHelpful, Math.max(0, total - helpful))
  const rate = Number.isFinite(raw.helpfulRate) ? Number(raw.helpfulRate) : (total > 0 ? helpful / total : 0)
  const skills = Array.isArray(raw.skills) ? raw.skills.slice(0, 12).map(s => ({
    skill: safeString(s?.skill ?? s?.name, 128), total: safeNumber(s?.total),
    helpful: safeNumber(s?.helpful), notHelpful: safeNumber(s?.notHelpful),
    helpfulRate: Number.isFinite(s?.helpfulRate) ? Number(s.helpfulRate) : 0,
    boost: Number.isFinite(s?.boost) ? Number(s.boost) : 0,
    lastAt: s?.lastAt ? safeString(s.lastAt, 40) : null,
  })) : []
  const recent = Array.isArray(raw.recent) ? raw.recent.slice(0, 6).map(r => ({
    skill: safeString(r?.skill, 128), helpful: r?.helpful === true, reason: safeString(r?.reason, 300), ts: safeString(r?.ts, 40),
  })) : []
  return {
    available: true, updatedAt: raw.updatedAt ? safeString(raw.updatedAt, 40) : null,
    total, helpful, notHelpful, helpfulRate: Math.max(0, Math.min(1, rate)),
    boostedSkills: safeNumber(raw.boostedSkills, Number.isFinite(raw.boostedSkills) ? raw.boostedSkills : skills.filter(s => s.boost !== 0).length),
    skills, recent,
  }
}

/** 默认反馈摘要：动态加载同目录 feedback.js（0.5.0 新增），不存在/失败时降级为空统计。 */
async function defaultFeedbackSummary(deps) {
  if (deps.feedbackSummary) return deps.feedbackSummary()
  try {
    const mod = await import('./feedback.js')
    if (typeof mod.feedbackSummary !== 'function') return null
    return await mod.feedbackSummary({ home: deps.home, file: path.join(deps.paths.routerDir, 'feedback.json') })
  } catch {
    return null
  }
}

/**
 * 汇总 doctor 摘要数据（只读）。返回给客户端 JSON 的完整形状；不修改任何文件。
 * 与 index.js skill_doctor 同口径：索引条目/磁盘有效技能/缺失/哈希过期/漏收/未哈希/隔离区/来源/最近审计/反馈/运行态。
 */
export async function buildHealthSummary(overrides = {}) {
  const deps = createUiDeps(overrides)
  const warnings = []
  const cwd = deps.cwd

  let indexDoc = { entries: [], source: null, mtime: 0 }
  try { indexDoc = deps.readIndex() ?? indexDoc } catch (error) { warnings.push(`读取索引失败：${errorText(error)}`) }
  const entries = Array.isArray(indexDoc?.entries) ? indexDoc.entries.filter(e => e && typeof e === 'object') : []

  let disk = []
  try {
    const scanned = deps.diskSkills()
    disk = Array.isArray(scanned) ? scanned.filter(s => s && !s.invalid) : []
  } catch (error) { warnings.push(`扫描磁盘技能失败：${errorText(error)}`) }

  const qdoc = readQuarantineDoc(deps)
  const qItems = sanitizeQuarantineItems(qdoc.items)
  const qNames = new Set(Object.values(qdoc.items ?? {}).map(it => safeString(it?.name ?? '', 128).toLowerCase()).filter(Boolean))
  for (const key of Object.keys(qdoc.items ?? {})) if (key) qNames.add(key.toLowerCase())

  const diskByPath = new Map()
  for (const s of disk) {
    if (typeof s.path === 'string' && s.path) diskByPath.set(path.resolve(s.path).toLowerCase(), s)
    if (typeof s.file === 'string' && s.file) diskByPath.set(path.resolve(s.file).toLowerCase(), s)
  }
  const missing = []
  const stale = []
  for (const e of entries) {
    const name = safeString(e.name, 128)
    if (!name || qNames.has(name.toLowerCase())) continue
    if (!e.path) { missing.push(name); continue }
    const d = diskByPath.get(path.resolve(String(e.path)).toLowerCase())
    if (!d) missing.push(name)
    else if (e.sha256 && d.sha256 && e.sha256 !== d.sha256) stale.push(name)
  }
  const indexedNames = new Set(entries.map(e => safeString(e.name, 128)))
  const unindexedArchived = disk
    .filter(s => s.archived && typeof s.name === 'string' && !indexedNames.has(s.name) && !qNames.has(s.name.toLowerCase()))
    .map(s => s.name)
  const unhashed = entries.filter(e => !e.sha256).length
  const flagged = entries.filter(e => e.quarantined === true).length
  const driftTotal = missing.length + stale.length + unindexedArchived.length

  let sourcesRaw = null
  try {
    sourcesRaw = typeof deps.sources === 'function' ? deps.sources(cwd) : listSources({ home: deps.home, cwd })
  } catch (error) { warnings.push(`读取来源失败：${errorText(error)}`) }

  let auditRecent = []
  try { auditRecent = sanitizeAuditEvents(await deps.readAuditEvents({ limit: 8 }), 8) } catch (error) { warnings.push(`读取审计失败：${errorText(error)}`) }

  let feedbackRaw = null
  try { feedbackRaw = await defaultFeedbackSummary(deps) } catch (error) { warnings.push(`读取反馈统计失败：${errorText(error)}`) }

  let lastSweep = null
  try { lastSweep = sanitizeLastSweep(await deps.getLastSweep()) } catch { lastSweep = null }
  let watchdog = null
  try { watchdog = sanitizeWatchdog(await deps.getWatchdog()) } catch { watchdog = null }
  let stats = null
  try { stats = sanitizeStats(await deps.getStats()) } catch { stats = null }

  let userRootCount = 0
  let projectRootCount = 0
  try { userRootCount = deps.userRoots().filter(r => r && r.exists !== false).length } catch { /* ignore */ }
  try { projectRootCount = deps.projectRootsFor(cwd).length } catch { /* ignore */ }

  const rootCounts = {
    userRoots: sourcesRaw && Array.isArray(sourcesRaw.userRoots) ? sourcesRaw.userRoots.filter(r => r && r.exists !== false).length : userRootCount,
    projectRoots: sourcesRaw && Array.isArray(sourcesRaw.projectRoots) ? sourcesRaw.projectRoots.length : projectRootCount,
  }
  const sources = sanitizeSources(sourcesRaw)

  const indexCount = entries.length
  const diskTotal = disk.length
  return {
    ok: true,
    plugin: UI_PLUGIN_ID,
    version: deps.version,
    generatedAt: new Date().toISOString(),
    home: deps.home,
    capabilities: {
      release: typeof deps.rebuildIndex === 'function',
      readOnly: true,
    },
    index: {
      count: indexCount,
      flagged,
      source: safeString(indexDoc?.source, 500),
      updatedAt: Number.isFinite(indexDoc?.mtime) && indexDoc.mtime > 0 ? new Date(indexDoc.mtime).toISOString() : null,
      unhashed,
    },
    disk: {
      total: diskTotal,
      archived: disk.filter(s => s.archived).length,
      userRoots: rootCounts.userRoots,
      projectRoots: rootCounts.projectRoots,
    },
    drift: {
      total: driftTotal,
      missing: missing.slice(0, 50),
      stale: stale.slice(0, 50),
      unindexedArchived: unindexedArchived.slice(0, 50),
      missingCount: missing.length,
      staleCount: stale.length,
      unindexedArchivedCount: unindexedArchived.length,
      unhashed,
      clean: driftTotal === 0,
    },
    quarantine: {
      count: qItems.length,
      items: qItems,
      flagged,
      mismatch: flagged !== qItems.length,
    },
    guard: { enabled: deps.guardEnabled, lastSweep },
    sources,
    audit: { file: deps.paths.auditFile, recent: auditRecent },
    feedback: normalizeFeedback(feedbackRaw),
    runtime: { stats, watchdog },
    warnings: warnings.length ? warnings : [],
  }
}

/** 同源兜底检查（官方 WebServer/Connection 已做 Host/Origin 校验；这里再拒一次明确的跨站请求）。 */
export function parseAuthority(value) {
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  if (!v) return null
  try {
    const u = new URL(`http://${v}`)
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null
    return { host: u.host, hostname: u.hostname, port: u.port }
  } catch { return null }
}

function trustedAuthority(host, trustedHosts) {
  const h = parseAuthority(host)
  if (!h) return false
  if (h.hostname === '127.0.0.1' || h.hostname === 'localhost' || h.hostname === '[::1]' || h.hostname === '::1') return true
  for (const entry of Array.isArray(trustedHosts) ? trustedHosts : []) {
    const e = parseAuthority(entry)
    if (!e) continue
    if (e.port === '' ? e.hostname === h.hostname : e.host === h.host) return true
  }
  return false
}

export function isSameOriginRequest(req, trustedHosts = []) {
  const headers = req?.headers ?? {}
  const host = typeof headers.host === 'string' ? headers.host.toLowerCase() : undefined
  if (host !== undefined && host !== '' && !trustedAuthority(host, trustedHosts)) return false
  if (headers['sec-fetch-site'] === 'cross-site') return false
  const origin = headers.origin
  if (origin === undefined) return true // Desktop 代理可能剥离 Origin；认证仍由 route auth 负责
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
  try {
    const ou = new URL(origin)
    if (host === undefined || host === '') return false
    if (ou.host === host) return true
    const hu = parseAuthority(host)
    // 新版浏览器对 loopback 同源可能省略端口；只在 loopback host 上容忍。
    if (hu && ou.port === '' && ou.hostname === hu.hostname && (hu.hostname === '127.0.0.1' || hu.hostname === 'localhost' || hu.hostname === '[::1]' || hu.hostname === '::1')) return true
    return false
  } catch { return false }
}

export function validateReleaseRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, code: 'invalid_body', error: '请求体必须是 JSON 对象' }
  const keys = Object.keys(body)
  const extra = keys.filter(k => !BODY_FIELDS.has(k))
  if (extra.length) return { ok: false, code: 'unexpected_field', error: `不支持的字段：${extra.slice(0, 4).join(', ')}` }
  if (body.confirm !== true) return { ok: false, code: 'confirmation_required', error: '必须明确确认（confirm: true）后才能释放隔离' }
  if (typeof body.name !== 'string') return { ok: false, code: 'invalid_name', error: '技能名必须是字符串' }
  const name = body.name.trim()
  if (!SKILL_NAME_RE.test(name)) return { ok: false, code: 'invalid_name', error: '技能名不合法（仅允许字母/数字/点/下划线/连字符，长度 1–128）' }
  if (typeof body.reason !== 'string') return { ok: false, code: 'invalid_reason', error: '释放理由必须是字符串' }
  const reason = body.reason.trim()
  if (reason.length < 1) return { ok: false, code: 'reason_required', error: '必须填写释放理由' }
  if (reason.length > MAX_RELEASE_REASON) return { ok: false, code: 'reason_too_long', error: `释放理由不能超过 ${MAX_RELEASE_REASON} 个字符` }
  if (CONTROL_RE.test(reason)) return { ok: false, code: 'invalid_reason', error: '释放理由包含非法控制字符' }
  return { ok: true, value: { name, reason } }
}

/** 读取有上限的 JSON 请求体；超限 413，非法 JSON 400。 */
export function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    let done = false
    const chunks = []
    const fail = (message, status, code) => {
      if (done) return
      done = true
      const err = new Error(message)
      err.status = status
      err.code = code
      reject(err)
    }
    req.on('data', chunk => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      size += buf.length
      if (size > maxBytes) {
        fail('请求体过大', 413, 'body_too_large')
        try { req.destroy?.() } catch { /* ignore */ }
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) { const e = new Error('请求体不能为空'); e.status = 400; e.code = 'invalid_body'; reject(e); return }
      try { resolve(JSON.parse(text)) } catch { const e = new Error('请求体不是合法 JSON'); e.status = 400; e.code = 'invalid_json'; reject(e) }
    })
    req.on('error', error => {
      if (done) return
      done = true
      const e = new Error(`读取请求体失败：${errorText(error)}`); e.status = 400; e.code = 'body_read_failed'; reject(e)
    })
  })
}

function contentTypeIsJson(req) {
  const raw = req?.headers?.['content-type']
  if (typeof raw !== 'string') return false
  return raw.split(';')[0].trim().toLowerCase() === 'application/json'
}

export function writeJson(res, status, body, extraHeaders = {}) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v)
    // 额外把 JSON 中的 <, >, & 写成 \u003c/\u003e/\u0026：即使响应被错误地嵌入 HTML，
    // 也不会形成 </script> 或标签；JSON.parse 后仍是原始文本，由 React 再次转义显示。
    const safe = JSON.stringify(body)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
    res.end(safe)
  } catch {
    try { res.end() } catch { /* ignore */ }
  }
}

/**
 * 构造待注册的路由定义（不自动挂载，便于单测与 registerUiPanel 复用）。
 * @param {object} [deps] 见 docs/UI.md 的接线清单
 */
export function createUiRoutes(overrides = {}) {
  const deps = createUiDeps(overrides)
  const trustedHostsOf = () => {
    const list = []
    if (typeof overrides.trustedHosts === 'function') { try { list.push(...(overrides.trustedHosts() ?? [])) } catch { /* ignore */ } }
    else if (Array.isArray(overrides.trustedHosts)) list.push(...overrides.trustedHosts)
    return list.filter(x => typeof x === 'string')
  }
  let releaseChain = Promise.resolve()

  function authorized(req, res, peer) {
    if (peer === undefined || peer === null || peer === false || peer === '') {
      writeJson(res, 401, { ok: false, code: 'unauthenticated', error: '需要已认证的 DSH 会话' })
      return false
    }
    if (!isSameOriginRequest(req, trustedHostsOf())) {
      writeJson(res, 403, { ok: false, code: 'untrusted_origin', error: '拒绝非同源请求' })
      return false
    }
    return true
  }

  async function health(req, res, peer) {
    if (!authorized(req, res, peer)) return
    if (req.method !== 'GET') return writeJson(res, 405, { ok: false, code: 'method_not_allowed', error: '仅支持 GET' }, { allow: 'GET' })
    try {
      const summary = await buildHealthSummary({ ...overrides, home: deps.home, version: deps.version })
      writeJson(res, 200, summary)
    } catch (error) {
      writeJson(res, 500, { ok: false, code: 'health_failed', error: `读取健康状态失败：${errorText(error)}` })
    }
  }

  async function releaseNow(req, res, peer) {
    if (!authorized(req, res, peer)) return
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, code: 'method_not_allowed', error: '仅支持 POST' }, { allow: 'POST' })
    if (!contentTypeIsJson(req)) return writeJson(res, 415, { ok: false, code: 'unsupported_media_type', error: '写接口仅接受 application/json' })
    let body
    try { body = await readJsonBody(req, MAX_BODY_BYTES) } catch (error) {
      return writeJson(res, Number.isFinite(error?.status) ? error.status : 400, { ok: false, code: error?.code ?? 'invalid_body', error: errorText(error) })
    }
    const valid = validateReleaseRequest(body)
    if (!valid.ok) return writeJson(res, 400, { ok: false, code: valid.code, error: valid.error })
    const { name, reason } = valid.value
    const key = name.toLowerCase()

    const before = readQuarantineDoc(deps)
    const current = before.items?.[key]
    if (!current) return writeJson(res, 404, { ok: false, code: 'not_quarantined', error: `技能「${name}」当前不在隔离区` })
    if (typeof deps.rebuildIndex !== 'function') {
      return writeJson(res, 503, { ok: false, code: 'release_unavailable', error: '宿主未注入重建索引回调，面板暂不能释放隔离' })
    }

    let released
    try { released = await deps.releaseSkill(name, { reason, via: 'ui', source: 'ui' }) } catch (error) {
      return writeJson(res, 500, { ok: false, code: 'release_failed', error: `释放隔离失败：${errorText(error)}` })
    }
    if (!released || released.ok !== true) {
      const why = safeString(released?.reason ?? 'not quarantined', 120)
      return writeJson(res, why === 'not quarantined' ? 404 : 409, { ok: false, code: why === 'not quarantined' ? 'not_quarantined' : 'release_failed', error: `释放隔离失败：${why === 'not quarantined' ? '技能不在隔离区' : why}` })
    }
    const releasedName = safeString(released.name, 128) || name

    const auditEvent = { event: 'quarantine_release', name: releasedName, reason, via: 'ui', source: 'ui' }
    try {
      if (typeof deps.audit === 'function') await deps.audit(auditEvent)
      else appendAudit(auditEvent, { file: deps.paths.auditFile })
    } catch (error) {
      // 隔离已移除但审计写失败：回报明确错误，让维护者知道没有审计记录。
      return writeJson(res, 500, { ok: false, code: 'audit_failed', released: true, name: releasedName, error: `已释放隔离，但审计写入失败：${errorText(error)}` })
    }

    let rebuilt
    try {
      rebuilt = await deps.rebuildIndex({ onlyArchived: true, reason: 'release_quarantine_ui' })
    } catch (error) {
      try {
        const ev = { event: 'quarantine_release_rebuild_failed', name: releasedName, reason, error: errorText(error) }
        if (typeof deps.audit === 'function') await deps.audit(ev)
        else appendAudit(ev, { file: deps.paths.auditFile })
      } catch { /* 不遮蔽主错误 */ }
      return writeJson(res, 500, { ok: false, code: 'rebuild_failed', released: true, name: releasedName, error: `已释放隔离，但重建索引失败：${errorText(error)}` })
    }

    const after = readQuarantineDoc(deps)
    const requarantined = Boolean(after.items?.[key])
    const indexed = Number.isFinite(rebuilt?.indexed) ? rebuilt.indexed : (Number.isFinite(rebuilt?.total) ? rebuilt.total : null)
    const quarantined = Number.isFinite(rebuilt?.quarantined) ? rebuilt.quarantined : Object.keys(after.items ?? {}).length
    const message = requarantined
      ? `已释放并重建，但「${releasedName}」仍被静态扫描判定为高风险，已重新隔离。请修复高危内容后再试。`
      : `已释放「${releasedName}」并重建索引；当前隔离 ${quarantined} 项。`
    writeJson(res, 200, {
      ok: true, name: releasedName, released: true, requarantined,
      rebuilt: { indexed, quarantined, total: Number.isFinite(rebuilt?.total) ? rebuilt.total : null, scanned: Number.isFinite(rebuilt?.guard?.scanned) ? rebuilt.guard.scanned : null },
      audit: { event: auditEvent.event, via: 'ui' },
      message,
    })
  }

  function release(req, res, peer) {
    // 串行化释放：避免两个并发请求同时 based-on 同一份隔离区快照互相干扰。
    const run = () => releaseNow(req, res, peer)
    const next = releaseChain.then(run, run)
    releaseChain = next.catch(() => {})
    return next
  }

  return [
    { kind: 'exact', path: UI_PATHS.health, method: 'GET', auth: 'required', handler: health },
    { kind: 'exact', path: UI_PATHS.release, method: 'POST', auth: 'required', handler: release },
  ]
}

/**
 * 挂载到 DSH webServer：等待 webServer 服务出现（headless 下静默等待，不阻塞插件），
 * 所有路由显式 auth: 'required'（Connection 浏览器凭据/来源校验）。
 * @returns {() => void} 手动清理（ctx 卸载时 effect 也会自动清理）
 */
export function registerUiPanel(ctx, deps = {}) {
  if (!ctx || typeof ctx !== 'object') return () => {}
  const trustedHosts = () => {
    const list = []
    try {
      const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
      if (Array.isArray(connection?.trustedHosts)) list.push(...connection.trustedHosts)
    } catch { /* ignore */ }
    try {
      const ws = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
      if (typeof ws?.host === 'string' && ws.host && !['0.0.0.0', '::', '[::]'].includes(ws.host)) list.push(ws.host)
    } catch { /* ignore */ }
    if (typeof deps.getTrustedHosts === 'function') { try { list.push(...(deps.getTrustedHosts() ?? [])) } catch { /* ignore */ } }
    return list
  }
  const routes = createUiRoutes({ ...deps, trustedHosts })
  let disposed = false
  let manual = []
  const disposeAll = () => {
    disposed = true
    for (const d of manual.splice(0)) { try { if (typeof d === 'function') d() } catch { /* ignore */ } }
  }
  const mount = (sctx) => {
    if (disposed) return
    let ws = null
    try { ws = sctx?.webServer ?? (typeof sctx?.get === 'function' ? sctx.get('webServer') : null) } catch { ws = null }
    if (!ws || typeof ws.register !== 'function') return
    const register = () => {
      if (disposed) return
      const disposers = []
      try {
        for (const route of routes) {
          const dispose = ws.register({ kind: route.kind, path: route.path, auth: 'required', handler: route.handler })
          if (typeof dispose === 'function') disposers.push(dispose)
          manual.push(dispose)
        }
      } catch (error) {
        for (const d of disposers) { try { d?.() } catch { /* ignore */ } }
        ctx.logger?.warn?.(`[dsh-skill-router] UI 路由注册失败：${errorText(error)}`)
      }
      return () => { for (const d of disposers.splice(0)) { try { d?.() } catch { /* ignore */ } } }
    }
    const scope = sctx && sctx !== ctx ? sctx : ctx
    if (typeof scope?.effect === 'function') scope.effect(register, 'dsh-skill-router: ui panel routes')
    else register()
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['webServer'], mount)
    else mount(ctx)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-skill-router] UI 挂载失败（不影响工具/路由）：${errorText(error)}`)
  }
  return disposeAll
}
