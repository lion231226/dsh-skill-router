// 来源管理：本地技能根（用户级/项目级/可配置扩展）与上游仓库归因。
// 纯本地文件解析，无网络调用；配置缺失或损坏时回退到默认值，绝不抛出。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CONFIG_VERSION = 1
const DEFAULT_USER_ROOTS = [
  { id: 'user-dsh', sub: ['.dsh', 'skills'], label: 'DSH 用户技能' },
  { id: 'user-agents', sub: ['.agents', 'skills'], label: 'Agents 用户技能' },
]
const PROJECT_ROOT_DEFS = [
  { id: 'project-dsh', subdir: '.dsh/skills', parts: ['.dsh', 'skills'], label: '项目 .dsh 技能' },
  { id: 'project-agents', subdir: '.agents/skills', parts: ['.agents', 'skills'], label: '项目 .agents 技能' },
  { id: 'project-claude', subdir: '.claude/skills', parts: ['.claude', 'skills'], label: '项目 .claude 技能' },
]
const RESERVED_IDS = new Set([
  ...DEFAULT_USER_ROOTS.map(r => r.id),
  ...PROJECT_ROOT_DEFS.map(r => r.id),
])

// 远程来源（remoteSources）的 id 直接用作 ~/.dsh/skill-router/sources/<id> 目录名：
// 只允许安全字符，禁止 . / .. / 路径分隔符 / Windows 保留设备名。
const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const WINDOWS_RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/** 远程来源 id 是否可安全用作托管目录名（导出供 source-sync 复用）。 */
export function isValidRemoteId(id) {
  return typeof id === 'string' && REMOTE_ID_RE.test(id) && !WINDOWS_RESERVED_ID_RE.test(id)
}

/** 远端来源的托管安装根：~/.dsh/skill-router/sources/<id>。无效 id 返回 ''。 */
export function managedSourceDir(home, id) {
  if (!isValidRemoteId(id)) return ''
  return path.join(normalizeHome(home), '.dsh', 'skill-router', 'sources', id)
}

/** 远端来源的上级目录：~/.dsh/skill-router/sources。 */
export function managedSourcesRoot(home) {
  return path.join(normalizeHome(home), '.dsh', 'skill-router', 'sources')
}

function defaultHome() {
  return process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
}

function expandTilde(input, baseHome) {
  if (typeof input !== 'string') return ''
  const s = input.trim()
  if (s === '~') return baseHome
  if (/^~[\\/]/.test(s)) return path.join(baseHome, s.slice(1).replace(/^[\\/]+/, ''))
  return s
}

/** 规范化 home：去首尾空白、展开 ~、转绝对路径；无效输入回退到环境/系统 home。 */
export function normalizeHome(home) {
  const fallback = path.resolve(expandTilde(String(defaultHome()), os.homedir()))
  if (typeof home !== 'string' || !home.trim()) return fallback
  const expanded = expandTilde(home, os.homedir())
  return path.resolve(expanded || fallback)
}

function normalizePath(p, base) {
  const raw = expandTilde(String(p ?? ''), base)
  if (!raw) return ''
  return path.resolve(base, raw)
}

/** 调用方显式传入的路径（cwd、配置文件路径、upstreams 路径）：~ 按 home 展开，相对路径按进程 cwd 解析。 */
function resolveExplicitPath(p, home) {
  const raw = expandTilde(String(p ?? ''), home)
  if (!raw) return ''
  return path.resolve(raw)
}

function pathKey(p) {
  const resolved = path.resolve(String(p))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

function isPathToken(token) {
  const s = String(token ?? '').trim()
  if (!s) return false
  if (/^~($|[\\/])/.test(s) || /^[A-Za-z]:/.test(s) || s.startsWith('/') || s.startsWith('\\\\')) return true
  return s.includes('/') || s.includes('\\')
}

function slugifyId(text) {
  const s = String(text ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return s || 'root'
}

function uniqueId(baseId, used) {
  const clean = String(baseId ?? '').trim().replace(/\s+/g, '-') || 'custom-root'
  if (!used.has(clean)) return clean
  let i = 2
  while (used.has(`${clean}-${i}`)) i++
  return `${clean}-${i}`
}

function collectArray(doc, keys) {
  const out = []
  for (const key of keys) {
    const v = doc?.[key]
    if (Array.isArray(v)) out.push(...v)
  }
  return out
}

function collectExtraEntries(doc) {
  const out = []
  for (const key of ['extraRoots', 'extraUserRoots', 'customRoots', 'userRoots']) {
    if (Array.isArray(doc?.[key])) out.push(...doc[key])
  }
  if (Array.isArray(doc?.roots)) out.push(...doc.roots)
  else if (doc?.roots && typeof doc.roots === 'object') {
    for (const key of ['extra', 'extraRoots', 'user', 'userRoots', 'custom']) {
      if (Array.isArray(doc.roots[key])) out.push(...doc.roots[key])
    }
  }
  return out
}

function collectDisabledTokens(doc) {
  const out = []
  for (const key of ['disabledRoots', 'excludeRoots', 'ignoreRoots', 'disabled']) {
    if (Array.isArray(doc?.[key])) out.push(...doc[key])
  }
  if (doc?.roots && typeof doc.roots === 'object') {
    for (const key of ['disabled', 'exclude', 'excludeRoots', 'disabledRoots']) {
      if (Array.isArray(doc.roots[key])) out.push(...doc.roots[key])
    }
  }
  return out
}

function collectDisabledSources(doc) {
  return collectArray(doc, ['disabledSources', 'disabledUpstreams', 'disabledRepos'])
}

function normalizeExtraRoots(entries, home) {
  const out = []
  const usedIds = new Set(RESERVED_IDS)
  const seen = new Set()
  for (const entry of entries) {
    let rawPath = ''
    let explicitId = ''
    let label = ''
    let enabled = true
    if (typeof entry === 'string') {
      rawPath = entry
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      rawPath = entry.path ?? entry.dir ?? entry.root ?? entry.location ?? ''
      explicitId = typeof entry.id === 'string' ? entry.id.trim() : ''
      label = typeof entry.label === 'string' ? entry.label.trim() : (typeof entry.title === 'string' ? entry.title.trim() : '')
      enabled = entry.enabled !== false && entry.disabled !== true
    } else {
      continue
    }
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue
    const dir = normalizePath(rawPath, home)
    if (!dir) continue
    const baseId = explicitId || `custom-${slugifyId(path.basename(dir)).toLowerCase()}`
    const id = uniqueId(baseId, usedIds)
    usedIds.add(id)
    const key = `${pathKey(dir)}|${enabled ? '1' : '0'}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      id, dir, enabled, scope: 'user', kind: 'extra', source: 'config',
      ...(label ? { label } : {}),
    })
  }
  return out
}

function normalizeDisabledRoots(tokens, home) {
  const out = []
  const seen = new Set()
  for (const token of tokens) {
    if (typeof token !== 'string') continue
    const raw = token.trim()
    if (!raw) continue
    const value = isPathToken(raw) ? normalizePath(raw, home) : raw
    const key = isPathToken(raw) ? pathKey(value) : value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

function normalizeDisabledSources(tokens) {
  const out = []
  const seen = new Set()
  for (const token of tokens) {
    if (typeof token !== 'string') continue
    const raw = token.trim()
    if (!raw) continue
    const key = raw.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(raw)
  }
  return out
}

/**
 * 归一 sources.json 的 remoteSources（数组，或 { id: {...} } 映射）。
 * 保留旧式 extraRoots / disabled* 逻辑不变；无效 id / 重复 id 不静默吞掉，记入 errors。
 * repo/ref/subdir 的语义安全校验在 source-sync.js 的 plan/apply 里做（这里只做形状归一，便于诊断）。
 */
function normalizeRemoteSources(doc) {
  const rawList = []
  const src = doc?.remoteSources
  if (Array.isArray(src)) {
    src.forEach((entry, index) => rawList.push({ entry, index }))
  } else if (src && typeof src === 'object') {
    Object.entries(src).forEach(([key, entry], index) => rawList.push({
      entry: entry && typeof entry === 'object' && !Array.isArray(entry) ? { ...entry, id: entry.id ?? key } : entry,
      index,
    }))
  }
  const out = []
  const errors = []
  const used = new Set()
  for (const { entry, index } of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push({ index, id: null, error: 'invalid entry: expected object' })
      continue
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!isValidRemoteId(id)) {
      errors.push({ index, id: id || null, error: 'invalid id: must match [A-Za-z0-9][A-Za-z0-9._-]{0,63} and not be a reserved device name' })
      continue
    }
    const lower = id.toLowerCase()
    if (used.has(lower)) {
      errors.push({ index, id, error: 'duplicate id' })
      continue
    }
    used.add(lower)
    const pickString = (...keys) => {
      for (const key of keys) {
        if (typeof entry[key] === 'string') {
          const v = entry[key].trim()
          if (v) return v
        }
      }
      return ''
    }
    const repo = pickString('repo', 'url')
    const hasRefKey = ['ref', 'branch', 'tag'].some(k => typeof entry[k] === 'string')
    const refRaw = pickString('ref', 'branch', 'tag')
    const subdir = typeof entry.subdir === 'string' ? entry.subdir.trim() : ''
    const trustRaw = typeof entry.trust === 'string' ? entry.trust.trim().toLowerCase() : ''
    const trust = trustRaw || 'unknown'
    const enabled = entry.enabled !== false && entry.disabled !== true
    const publicKey = pickString('publicKey', 'public_key')
    const requireSignature = entry.requireSignature === true || entry.require_signature === true
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    out.push({
      id, repo, ref: refRaw || (hasRefKey ? '' : 'HEAD'), subdir, trust, enabled, publicKey, requireSignature,
      ...(label ? { label } : {}),
    })
  }
  return { remoteSources: out, remoteSourceErrors: errors }
}

/**
 * 读取 ~/.dsh/skill-router/sources.json（可用 opts.home / opts.path 覆盖）。
 * 缺失、坏 JSON、非对象根都回退到默认配置；返回：
 * { ok, exists, path, error, version, extraUserRoots:[{id,dir,enabled,label?}], disabledRoots, disabledSources }
 */
export function loadSourcesConfig(opts = {}) {
  if (typeof opts === 'string') opts = { home: opts }
  opts = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {}
  const home = normalizeHome(opts.home)
  const configPath = opts.path
    ? resolveExplicitPath(opts.path, home)
    : opts.configPath
      ? resolveExplicitPath(opts.configPath, home)
      : path.join(home, '.dsh', 'skill-router', 'sources.json')

  let doc = null
  let ok = false
  let exists = false
  let error = null
  if (opts.config && typeof opts.config === 'object' && !Array.isArray(opts.config)) {
    doc = opts.config
    ok = true
    exists = opts.exists === true
  } else {
    let raw
    try {
      raw = fs.readFileSync(configPath, 'utf8')
      exists = true
    } catch (err) {
      error = err?.code === 'ENOENT' ? 'missing' : `read failed: ${String(err?.message ?? err)}`
    }
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          doc = parsed
          ok = true
        } else {
          error = 'invalid shape: expected JSON object'
        }
      } catch (err) {
        error = `invalid JSON: ${String(err?.message ?? err)}`
      }
    }
  }

  const safeDoc = doc ?? {}
  const extraUserRoots = normalizeExtraRoots(collectExtraEntries(safeDoc), home)
  const disabledRoots = normalizeDisabledRoots(collectDisabledTokens(safeDoc), home)
  const disabledSources = normalizeDisabledSources(collectDisabledSources(safeDoc))
  const { remoteSources, remoteSourceErrors } = normalizeRemoteSources(safeDoc)
  const version = Number.isInteger(safeDoc.version) ? safeDoc.version : CONFIG_VERSION

  return {
    ok, exists, path: configPath, error,
    version, extraUserRoots, disabledRoots, disabledSources, remoteSources, remoteSourceErrors,
  }
}

function resolveConfig(home, opts = {}) {
  const c = opts?.config
  if (c && typeof c === 'object' && !Array.isArray(c)
      && Array.isArray(c.extraUserRoots) && Array.isArray(c.disabledRoots)
      && typeof c.path === 'string' && typeof c.ok === 'boolean') {
    return {
      ...c,
      remoteSources: Array.isArray(c.remoteSources) ? c.remoteSources : [],
      remoteSourceErrors: Array.isArray(c.remoteSourceErrors) ? c.remoteSourceErrors : [],
    }
  }
  return loadSourcesConfig({
    home,
    ...(c && typeof c === 'object' && !Array.isArray(c) ? { config: c } : {}),
    ...(opts?.configPath ? { configPath: opts.configPath } : {}),
  })
}

function idMatches(token, id) {
  if (typeof token !== 'string' || typeof id !== 'string') return false
  const t = token.trim().toLowerCase()
  const v = id.toLowerCase()
  if (!t) return false
  if (!t.includes('*')) return t === v
  const re = new RegExp('^' + t.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i')
  return re.test(v)
}

function isRootDisabled(root, config, home) {
  for (const token of config?.disabledRoots ?? []) {
    const raw = String(token ?? '').trim()
    if (!raw) continue
    if (isPathToken(raw)) {
      if (pathKey(normalizePath(raw, home)) === pathKey(root.dir)) return true
      continue
    }
    const lower = raw.toLowerCase()
    if (lower === 'project' || lower === 'projects' || lower === 'scope:project') {
      if (root.scope === 'project') return true
      continue
    }
    if (lower === 'user' || lower === 'users' || lower === 'scope:user') {
      if (root.scope === 'user') return true
      continue
    }
    if (idMatches(raw, root.id)) return true
    if (root.remoteId && idMatches(raw, root.remoteId)) return true
  }
  return false
}

function rootExists(dir) {
  return isDirectory(dir)
}

/**
 * 解析用户级技能根：默认 ~/.dsh/skills、~/.agents/skills，再按配置追加额外根。
 * 返回启用的根（默认根即使目录不存在也保留，带 exists 标记，供诊断）；顺序即优先级。
 */
export function resolveUserRoots(home, opts = {}) {
  if (home && typeof home === 'object') { opts = home; home = opts.home }
  opts = opts && typeof opts === 'object' ? opts : {}
  const homeDir = normalizeHome(home ?? opts.home)
  const config = resolveConfig(homeDir, opts)
  const roots = []
  const seen = new Set()

  for (const def of DEFAULT_USER_ROOTS) {
    const dir = path.join(homeDir, ...def.sub)
    const root = {
      id: def.id, dir, scope: 'user', kind: 'default', source: 'default',
      enabled: true, exists: rootExists(dir), label: def.label,
    }
    if (isRootDisabled(root, config, homeDir)) continue
    const key = pathKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(root)
  }

  for (const extra of config.extraUserRoots ?? []) {
    if (!extra || extra.enabled === false) continue
    const root = {
      id: extra.id, dir: extra.dir, scope: 'user', kind: 'extra', source: 'config',
      enabled: true, exists: rootExists(extra.dir),
      ...(extra.label ? { label: extra.label } : {}),
    }
    if (isRootDisabled(root, config, homeDir)) continue
    const key = pathKey(root.dir)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(root)
  }

  // 已安装的托管远程来源根：~/.dsh/skill-router/sources/<id>（仅真实存在的目录）。
  // 配置里 enabled:false 的来源不纳入；未在 remoteSources 声明但目录已安装的也纳入（便于恢复/手工部署）。
  const configured = new Map()
  for (const rs of config.remoteSources ?? []) {
    if (rs && isValidRemoteId(rs.id) && !configured.has(rs.id.toLowerCase())) configured.set(rs.id.toLowerCase(), rs)
  }
  const managedSpecs = []
  const listed = new Set()
  for (const rs of config.remoteSources ?? []) {
    if (!rs || !isValidRemoteId(rs.id)) continue
    const key = rs.id.toLowerCase()
    if (listed.has(key)) continue
    listed.add(key)
    if (rs.enabled === false) continue
    managedSpecs.push({ id: rs.id, ...(rs.label ? { label: rs.label } : {}) })
  }
  const sourcesRoot = managedSourcesRoot(homeDir)
  let discovered = []
  try {
    discovered = fs.readdirSync(sourcesRoot, { withFileTypes: true })
      .filter(e => e.isDirectory() && isValidRemoteId(e.name))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b))
  } catch { /* sources 目录尚不存在：无托管根 */ }
  for (const name of discovered) {
    const key = name.toLowerCase()
    if (listed.has(key)) continue
    const cfgEntry = configured.get(key)
    if (cfgEntry && cfgEntry.enabled === false) continue
    listed.add(key)
    managedSpecs.push({ id: name, ...(cfgEntry?.label ? { label: cfgEntry.label } : {}) })
  }
  for (const spec of managedSpecs) {
    const dir = managedSourceDir(homeDir, spec.id)
    if (!dir || !isDirectory(dir)) continue
    const root = {
      id: `source:${spec.id}`, remoteId: spec.id, dir, scope: 'user', kind: 'managed', source: 'remote',
      enabled: true, exists: true, label: spec.label || `远程来源 ${spec.id}`,
    }
    if (isRootDisabled(root, config, homeDir)) continue
    const key = pathKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(root)
  }
  return roots
}

/**
 * 解析项目级技能根：仅返回 <cwd>/.dsh/skills、<cwd>/.agents/skills、<cwd>/.claude/skills 中真实存在的目录。
 * 不缓存、不跨 cwd 复用；sources.json 的 disabledRoots 同样生效。
 */
export function resolveProjectRoots(cwd, home, opts = {}) {
  if (cwd && typeof cwd === 'object') { opts = cwd; home = opts.home; cwd = opts.cwd }
  if (typeof home === 'object' && home !== null) { opts = home; home = undefined }
  opts = opts && typeof opts === 'object' ? opts : {}
  if (typeof cwd !== 'string' || !cwd.trim()) return []
  const homeDir = normalizeHome(home ?? opts.home)
  const cwdAbs = resolveExplicitPath(cwd, homeDir)
  if (!cwdAbs) return []
  const config = resolveConfig(homeDir, opts)
  const roots = []
  const seen = new Set()
  for (const def of PROJECT_ROOT_DEFS) {
    const dir = path.join(cwdAbs, ...def.parts)
    if (!isDirectory(dir)) continue
    const root = {
      id: def.id, dir, scope: 'project', kind: 'project', source: 'project',
      enabled: true, exists: true, subdir: def.subdir, label: def.label,
    }
    if (isRootDisabled(root, config, homeDir)) continue
    const key = pathKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(root)
  }
  return roots
}

// ── 上游仓库归因（upstreams.json）──────────────────────────────────────────

function readUpstreamsDoc(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch { /* missing / corrupt / unreadable: 当作空 */ }
  return null
}

/** 把 https://github.com/cursor/plugins(.git)、git@github.com:cursor/plugins.git 或 cursor/plugins 归一为 owner/repo。 */
export function normalizeRepoSlug(repo) {
  if (typeof repo !== 'string') return ''
  let s = repo.trim()
  if (!s) return ''
  let host = ''
  let m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/]+)\/(.*)$/.exec(s)
  if (m) {
    host = m[1].replace(/^[^@]*@/, '').toLowerCase()
    s = m[2]
  } else if (!/^[A-Za-z]:[\\/]/.test(s)) {
    m = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(s)
    if (m) { host = m[1].toLowerCase(); s = m[2] }
  }
  if (!host) {
    const plainHost = /^(?:www\.)?github\.com\/(.+)$/i.exec(s)
    if (plainHost) { host = 'github.com'; s = plainHost[1] }
  }
  s = s.split(/[?#]/)[0].replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  if (!s) return ''
  const segs = s.split('/').filter(Boolean)
  if (host === 'github.com' || host === 'www.github.com') return segs.slice(0, 2).join('/')
  if (segs.length > 2 && host) return segs.slice(-2).join('/')
  return segs.join('/')
}

function collectUpstreamNames(entry) {
  const names = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const v = value.trim()
    if (v && !names.includes(v)) names.push(v)
  }
  const addMaybeObject = (value, targetKeys = ['name', 'to', 'newName', 'renamedTo', 'variant', 'value']) => {
    if (typeof value === 'string') { add(value); return }
    if (!value || typeof value !== 'object') return
    for (const key of targetKeys) if (typeof value[key] === 'string') { add(value[key]); return }
  }
  if (Array.isArray(entry.names)) {
    for (const n of entry.names) addMaybeObject(n)
  }
  if (Array.isArray(entry.skills)) {
    for (const s of entry.skills) {
      if (typeof s === 'string') add(s)
      else if (s && typeof s === 'object') add(s.name)
    }
  }
  // renamed: 旧名 → 新名（变体名）；只登记新名，避免旧名抢走别家同名技能。
  if (entry.renamed && typeof entry.renamed === 'object' && !Array.isArray(entry.renamed)) {
    for (const v of Object.values(entry.renamed)) addMaybeObject(v)
  }
  if (Array.isArray(entry.variants)) {
    for (const v of entry.variants) addMaybeObject(v, ['name', 'to', 'newName', 'renamedTo', 'variant', 'value'])
  } else if (entry.variants && typeof entry.variants === 'object') {
    for (const v of Object.values(entry.variants)) addMaybeObject(v, ['name', 'to', 'newName', 'renamedTo', 'variant', 'value'])
    for (const k of Object.keys(entry.variants)) {
      // 若 variants 是 {新名: true} 之类的映射，仅当值不是对象/字符串别名目标时把键当作新名补充
      const v = entry.variants[k]
      if (v === true || v === undefined || v === null) add(k)
    }
  }
  return names
}

function makeDisabledSourceMatcher(disabledSources) {
  const tokens = new Set()
  for (const raw of disabledSources ?? []) {
    if (typeof raw !== 'string') continue
    const t = raw.trim()
    if (!t) continue
    tokens.add(t.toLowerCase())
    const slug = normalizeRepoSlug(t)
    if (slug) tokens.add(slug.toLowerCase())
  }
  return (id, entry, slug) => {
    if (!tokens.size) return false
    if (tokens.has(String(id).toLowerCase())) return true
    if (slug && tokens.has(slug.toLowerCase())) return true
    if (entry?.repo && tokens.has(String(entry.repo).trim().toLowerCase())) return true
    return false
  }
}

function upstreamInfo(id, entry, slug) {
  const ref = typeof entry.ref === 'string' && entry.ref.trim()
    ? entry.ref.trim()
    : typeof entry.branch === 'string' && entry.branch.trim()
      ? entry.branch.trim()
      : typeof entry.tag === 'string' && entry.tag.trim()
        ? entry.tag.trim()
        : null
  const commit = typeof entry.commit === 'string' && entry.commit.trim() ? entry.commit.trim() : null
  const info = { repo: slug, ref, commit, upstream: id }
  if (typeof entry.subdir === 'string' && entry.subdir.trim()) info.subdir = entry.subdir.trim()
  if ((typeof entry.version === 'string' && entry.version.trim()) || typeof entry.version === 'number') info.version = String(entry.version).trim()
  return info
}

/**
 * 读取 upstreams.json → Map<技能名, { repo, ref, commit, upstream, subdir?, version? }>。
 * repo 归一为 owner/repo slug；同名冲突保留先出现的归属；缺失/坏 JSON 返回空 Map。
 * 可用第二参数 {home, config, path} 或第一参数对象覆盖；sources.json 的 disabledSources 命中时跳过该上游。
 */
export function loadUpstreamAttribution(upstreamsPath, opts = {}) {
  let explicitPath = null
  if (typeof upstreamsPath === 'string') {
    if (upstreamsPath.trim()) explicitPath = upstreamsPath
  } else if (upstreamsPath && typeof upstreamsPath === 'object') {
    opts = upstreamsPath
  }
  opts = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {}
  const home = normalizeHome(opts.home)
  const file = explicitPath
    ? resolveExplicitPath(explicitPath, home)
    : opts.path
      ? resolveExplicitPath(opts.path, home)
      : path.join(home, '.dsh', 'skill-router', 'upstreams.json')
  const map = new Map()
  const doc = readUpstreamsDoc(file)
  if (!doc) return map
  const config = opts.config === false
    ? { disabledSources: [] }
    : resolveConfig(home, { ...(opts.config && typeof opts.config === 'object' ? { config: opts.config } : {}) })
  const isDisabled = makeDisabledSourceMatcher(config.disabledSources)
  for (const [id, entry] of Object.entries(doc)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (entry.disabled === true) continue
    const slug = normalizeRepoSlug(entry.repo)
    if (!slug) continue
    if (isDisabled(id, entry, slug)) continue
    const names = collectUpstreamNames(entry)
    if (!names.length) continue
    const base = upstreamInfo(id, entry, slug)
    for (const name of names) {
      if (map.has(name)) continue
      map.set(name, { ...base })
    }
  }
  return map
}

// ── 来源清单（供 skill_sources 工具/诊断）────────────────────────────────────

function countSkillDirs(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  let count = 0
  for (const e of entries) {
    if (!e.isDirectory()) continue
    try {
      if (fs.statSync(path.join(dir, e.name, 'SKILL.md')).isFile()) count++
    } catch { /* 缺 SKILL.md：不计入 */ }
  }
  return count
}

/**
 * 汇总当前 home + cwd 下的全部来源：启用的根（项目优先，其次用户级）、上游归因与配置状态。
 * 纯读取；项目根只来自传入的 cwd，不会泄漏到其它项目。
 */
export function listSources(options = {}) {
  if (typeof options === 'string') options = { home: options }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const home = normalizeHome(opts.home)
  const cwd = resolveExplicitPath(typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : process.cwd(), home)
  const config = resolveConfig(home, opts)
  const projectRoots = resolveProjectRoots(cwd, home, { config })
  const userRoots = resolveUserRoots(home, { config })
  const withCounts = (r) => ({ ...r, skillCount: countSkillDirs(r.dir) })
  const roots = [...projectRoots.map(withCounts), ...userRoots.map(withCounts)]
  const projectRootsOut = roots.filter(r => r.scope === 'project')
  const userRootsOut = roots.filter(r => r.scope === 'user')

  const upstreamsPath = opts.upstreamsPath
    ? resolveExplicitPath(opts.upstreamsPath, home)
    : path.join(home, '.dsh', 'skill-router', 'upstreams.json')
  const doc = readUpstreamsDoc(upstreamsPath)
  const isDisabled = makeDisabledSourceMatcher(config.disabledSources)
  const upstreams = []
  const attributedNames = new Set()
  if (doc) {
    for (const [id, entry] of Object.entries(doc)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const slug = normalizeRepoSlug(entry.repo)
      if (!slug) continue
      const enabled = entry.disabled !== true && !isDisabled(id, entry, slug)
      const names = collectUpstreamNames(entry)
      const base = upstreamInfo(id, entry, slug)
      if (enabled) for (const n of names) attributedNames.add(n)
      upstreams.push({
        id,
        ...(enabled ? {} : { disabled: true }),
        repo: base.repo,
        ref: base.ref,
        commit: base.commit,
        ...(base.subdir ? { subdir: base.subdir } : {}),
        ...(base.version ? { version: base.version } : {}),
        ...(typeof entry.installedAt === 'string' ? { installedAt: entry.installedAt } : {}),
        nameCount: names.length,
        renamed: entry.renamed && typeof entry.renamed === 'object' && !Array.isArray(entry.renamed) ? { ...entry.renamed } : {},
      })
    }
  }

  return {
    home, cwd,
    configPath: config.path,
    configOk: config.ok,
    configExists: config.exists,
    configError: config.error,
    roots,
    projectRoots: projectRootsOut,
    userRoots: userRootsOut,
    disabledRoots: [...(config.disabledRoots ?? [])],
    disabledSources: [...(config.disabledSources ?? [])],
    extraUserRoots: (config.extraUserRoots ?? []).map(r => ({ ...r })),
    remoteSources: (config.remoteSources ?? []).map(r => ({ ...r })),
    remoteSourceErrors: (config.remoteSourceErrors ?? []).map(e => ({ ...e })),
    upstreamsPath,
    upstreams,
    attributionCount: attributedNames.size,
  }
}

/**
 * 返回被 sources.json（或 upstreams 条目标记 disabled）禁用的上游所拥有的技能名集合。
 * 供索引重建抑制旧 dsh-skill-hub.json sidecar 的残留归因（评审 R1）。
 */
export function loadDisabledUpstreamNames(options = {}) {
  if (typeof options === 'string') options = { home: options }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const home = normalizeHome(opts.home)
  const upstreamsPath = opts.upstreamsPath
    ? resolveExplicitPath(opts.upstreamsPath, home)
    : opts.path
      ? resolveExplicitPath(opts.path, home)
      : path.join(home, '.dsh', 'skill-router', 'upstreams.json')
  const doc = readUpstreamsDoc(upstreamsPath)
  const names = new Set()
  if (!doc) return names
  const config = opts.config === false ? { disabledSources: [] } : resolveConfig(home, opts)
  const isDisabled = makeDisabledSourceMatcher(config.disabledSources)
  for (const [id, entry] of Object.entries(doc)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const slug = normalizeRepoSlug(entry.repo)
    if (!slug) continue
    if (entry.disabled === true || isDisabled(id, entry, slug)) {
      for (const n of collectUpstreamNames(entry)) names.add(String(n).toLowerCase())
    }
  }
  return names
}

/**
 * （可选）写入默认 sources.json 模板；默认不覆盖已有文件，传 {overwrite:true} 才覆盖。
 */
export function writeDefaultSourcesConfig(options = {}) {
  if (typeof options === 'string') options = { home: options }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
  const home = normalizeHome(opts.home)
  const file = opts.path
    ? resolveExplicitPath(opts.path, home)
    : opts.configPath
      ? resolveExplicitPath(opts.configPath, home)
      : path.join(home, '.dsh', 'skill-router', 'sources.json')
  try {
    if (fs.existsSync(file) && opts.overwrite !== true) {
      return { ok: true, written: false, path: file, reason: 'exists' }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const template = { version: CONFIG_VERSION, extraRoots: [], disabledRoots: [], disabledSources: [] }
    fs.writeFileSync(file, JSON.stringify(template, null, 2) + '\n', 'utf8')
    return { ok: true, written: true, path: file }
  } catch (err) {
    return { ok: false, written: false, path: file, error: String(err?.message ?? err) }
  }
}
