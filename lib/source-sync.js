// 远程技能来源同步（0.5.0 第二阶段）：
//   - planSourceSync：安全 git clone 到暂存区 → 子目录校验 → 扫描技能 → 与已安装版本 diff
//   - applySourceSync：确认 commit、拒绝 block 技能、可选 Ed25519 清单签名、备份、原子切换、写状态
//   - rollbackSource：切回上一备份并恢复 sources-state.json
//   - buildManifest / signManifest / verifyManifestSignature：Ed25519 清单签名辅助
//   - collectRuntimeSkills / createManagedSkillsProvider：宿主 ctx.skills 目录接入适配
//
// 安全约定：
//   - git 只用 spawnSync + shell:false + 参数数组；repo/ref 拒绝选项注入与控制字符；不递归拉 submodule。
//   - 静态扫描 block 默认且始终拒绝，旧安装目录保持原样。
//   - 所有函数对预期失败返回 {ok:false, code, error}，不向调用方抛异常（内部异常也归一为 INTERNAL）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  normalizeHome, loadSourcesConfig, resolveUserRoots,
  managedSourceDir, managedSourcesRoot, isValidRemoteId,
} from './sources.js'
import { scanSkillDir, sha256Text } from './guard.js'
import { parseSkillFrontmatter, scanSkills } from './indexer.js'
import { atomicWriteJson } from './store.js'

export const SOURCES_STATE_FILENAME = 'sources-state.json'
export const MANIFEST_FILENAME = 'skill-manifest.json'
export const MANIFEST_SIGNATURE_FILENAME = 'skill-manifest.json.sig'
export const MANIFEST_KIND = 'dsh-skill-source-manifest'
const STATE_SCHEMA_VERSION = 1
const MANIFEST_SCHEMA_VERSION = 1
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const MAX_SIG_BYTES = 16 * 1024
const MAX_SKILLS_PER_SOURCE = 2000
const GIT_TIMEOUT_MS = 120000
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function normalizeArgs(input) {
  if (typeof input === 'string') return { home: input }
  return isPlainObject(input) ? input : {}
}

function randomToken() {
  return `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
}

function compactTimestamp() {
  return new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error: String(error ?? code), ...extra }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)
}

function isInsideOrSame(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

function isDirectory(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

function isFile(p) {
  try { return fs.lstatSync(p).isFile() } catch { return false }
}

function routerDir(home) {
  return path.join(home, '.dsh', 'skill-router')
}

export function sourcesStatePath(opts = {}) {
  const home = normalizeHome(typeof opts === 'string' ? opts : opts?.home)
  if (isPlainObject(opts) && typeof opts.statePath === 'string' && opts.statePath.trim()) {
    return path.resolve(opts.statePath.trim())
  }
  return path.join(routerDir(home), SOURCES_STATE_FILENAME)
}

function stagingRoot(home) {
  return path.join(routerDir(home), 'staging')
}

function stagingDirFor(home, id) {
  const root = stagingRoot(home)
  const dir = path.join(root, id)
  if (!isInside(root, dir)) throw new Error('unsafe staging path')
  return dir
}

function backupsRootFor(home, id) {
  return path.join(routerDir(home), 'backups', id)
}

// ── 远程定义安全校验 ──────────────────────────────────────────────────────────

/**
 * repo/url 安全校验：禁止以 '-' 开头、控制字符、git remote helper（ext:: / fd:: 等）与非白名单 scheme。
 * 允许 https/http/ssh/git/file URL、git@host:path 形式与本地路径（测试夹具使用本地 git 仓库）。
 */
export function validateRemoteRepo(repo) {
  if (typeof repo !== 'string') return { ok: false, error: 'repo must be a string' }
  const value = repo.trim()
  if (!value) return { ok: false, error: 'repo is required' }
  if (value.length > 4096) return { ok: false, error: 'repo is too long' }
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: 'repo must not contain control characters' }
  if (value.startsWith('-')) return { ok: false, error: 'repo must not start with "-" (option injection)' }
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(value)) return { ok: false, error: 'git remote helper syntax (xxx::) is not allowed' }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(value)
  if (scheme) {
    const allowed = new Set(['https', 'http', 'ssh', 'git', 'file'])
    if (!allowed.has(scheme[1].toLowerCase())) return { ok: false, error: `unsupported URL scheme: ${scheme[1]}` }
  }
  // 无 "://" 的伪 scheme（javascript:、data:、file:/x 等）与 Windows 盘符区分：仅允许 C:\ 或 C:/
  if (!scheme && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) {
    return { ok: false, error: 'unsupported URL scheme or colon syntax in repo' }
  }
  return { ok: true, value }
}

/** git ref 校验：拒绝选项注入（'-' 开头）、控制字符/空白与 check-ref-format 危险字符。 */
export function validateRemoteRef(ref) {
  if (typeof ref !== 'string') return { ok: false, error: 'ref must be a string' }
  const value = ref.trim()
  if (!value) return { ok: false, error: 'ref is required' }
  if (value.length > 1024) return { ok: false, error: 'ref is too long' }
  if (/[\u0000-\u0020\u007f]/.test(value)) return { ok: false, error: 'ref must not contain control characters or whitespace' }
  if (value.startsWith('-')) return { ok: false, error: 'ref must not start with "-" (option injection)' }
  if (value === '@') return { ok: false, error: 'invalid ref: "@"' }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) return { ok: false, error: 'invalid ref: bad slash placement' }
  if (value.endsWith('.') || value.endsWith('.lock')) return { ok: false, error: 'invalid ref: must not end with "." or ".lock"' }
  if (value.includes('..') || value.includes('@{')) return { ok: false, error: 'invalid ref: contains ".." or "@{"' }
  if (/[\\~^:?*[\]\u007f]/.test(value)) return { ok: false, error: 'invalid ref: contains a character forbidden by git check-ref-format' }
  for (const part of value.split('/')) {
    if (!part) return { ok: false, error: 'invalid ref: empty path component' }
    if (part.startsWith('.')) return { ok: false, error: 'invalid ref: component must not start with "."' }
    if (part.endsWith('.lock')) return { ok: false, error: 'invalid ref: component must not end with ".lock"' }
  }
  // 40/64 位十六进制 commit 也满足上面的字符规则，放行。
  return { ok: true, value }
}

/** subdir 校验：拒绝绝对路径、盘符/UNC、'..' 段、控制字符与冒号；'.' 段归一掉。 */
export function validateSubdir(subdir) {
  if (subdir === undefined || subdir === null) return { ok: true, value: '' }
  if (typeof subdir !== 'string') return { ok: false, error: 'subdir must be a string' }
  const raw = subdir.trim()
  if (!raw || raw === '.') return { ok: true, value: '' }
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, error: 'subdir must not contain control characters' }
  if (path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) {
    return { ok: false, error: 'subdir must be a relative path without drive/UNC prefix' }
  }
  if (raw.includes(':')) return { ok: false, error: 'subdir must not contain ":"' }
  const segs = raw.split(/[\\/]+/).filter(Boolean)
  for (const seg of segs) {
    if (seg === '..') return { ok: false, error: 'subdir must not contain ".." path segments' }
  }
  return { ok: true, value: segs.filter(s => s !== '.').join('/') }
}

function validateSourceDefinition(source, id) {
  if (!isPlainObject(source)) return { ok: false, code: 'SOURCE_INVALID', error: 'source definition is not an object' }
  if (!isValidRemoteId(id)) return { ok: false, code: 'INVALID_ID', error: 'invalid source id' }
  const repoRes = validateRemoteRepo(source.repo)
  if (!repoRes.ok) return { ok: false, code: 'INVALID_REPO', error: repoRes.error }
  const refRes = validateRemoteRef(source.ref === undefined || source.ref === null ? 'HEAD' : source.ref)
  if (!refRes.ok) return { ok: false, code: 'INVALID_REF', error: refRes.error }
  const subRes = validateSubdir(source.subdir ?? '')
  if (!subRes.ok) return { ok: false, code: 'INVALID_SUBDIR', error: subRes.error }
  return { ok: true, repo: repoRes.value, ref: refRes.value, subdir: subRes.value }
}

// ── git 安全调用 ──────────────────────────────────────────────────────────────

function gitBin(opts) {
  return (typeof opts.gitPath === 'string' && opts.gitPath.trim())
    || (typeof opts.gitBin === 'string' && opts.gitBin.trim())
    || process.env.DSH_SKILL_ROUTER_GIT
    || 'git'
}

function runGit(args, { opts = {}, cwd, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const bin = gitBin(opts)
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'echo',
    GCM_INTERACTIVE: 'never',
    ...(isPlainObject(opts.gitEnv) ? opts.gitEnv : {}),
  }
  let res
  try {
    res = spawnSync(bin, args, {
      cwd,
      shell: false,
      encoding: 'utf8',
      windowsHide: true,
      timeout: Number.isFinite(opts.gitTimeoutMs) ? opts.gitTimeoutMs : timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env,
    })
  } catch (error) {
    return { ok: false, code: 'GIT_EXEC_FAILED', error: `failed to run git: ${String(error?.message ?? error)}` }
  }
  if (res.error) {
    const code = res.error.code === 'ENOENT' ? 'GIT_UNAVAILABLE' : (res.error.code === 'ETIMEDOUT' ? 'GIT_TIMEOUT' : 'GIT_EXEC_FAILED')
    return { ok: false, code, error: `git ${args[0] ?? ''} failed: ${String(res.error.message ?? res.error)}` }
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr ?? '').trim()
    const stdout = String(res.stdout ?? '').trim()
    return {
      ok: false, code: 'GIT_FAILED', status: res.status,
      error: `git ${args.slice(0, 2).join(' ')} exited ${res.status}: ${(stderr || stdout || '(no output)').slice(0, 600)}`,
      stdout, stderr,
    }
  }
  return { ok: true, stdout: String(res.stdout ?? '').trim(), stderr: String(res.stderr ?? '').trim() }
}

function checkGit(opts) {
  const res = runGit(['--version'], { opts, timeoutMs: 15000 })
  if (!res.ok) {
    if (res.code === 'GIT_UNAVAILABLE') {
      return { ok: false, code: 'GIT_UNAVAILABLE', error: `git executable not found (${gitBin(opts)}): git is required for source sync` }
    }
    return res
  }
  return { ok: true, version: res.stdout.split(/\r?\n/)[0] ?? '' }
}

function resolveStagedRef(stagingDir, ref, opts) {
  const looksHex = /^[0-9a-fA-F]{40}$|^[0-9a-fA-F]{64}$/.test(ref)
  const candidates = looksHex
    ? [ref, `refs/tags/${ref}`, `refs/remotes/origin/${ref}`]
    : [
        ref,
        `refs/tags/${ref}`,
        `refs/remotes/origin/${ref}`,
        `origin/${ref}`,
        ...(ref.startsWith('refs/heads/') ? [`refs/remotes/origin/${ref.slice('refs/heads/'.length)}`] : []),
      ]
  for (const candidate of candidates) {
    if (candidate.startsWith('-')) continue
    const res = runGit(['-C', stagingDir, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${candidate}^{commit}`], { opts, timeoutMs: 20000 })
    if (res.ok && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(res.stdout.trim())) return { ok: true, commit: res.stdout.trim().toLowerCase() }
  }
  return { ok: false, code: 'REF_NOT_FOUND', error: `ref not found after clone: ${ref}` }
}

function cloneIntoStaging({ home, id, repo, ref, stagingDir, opts }) {
  const stagingRootDir = stagingRoot(home)
  // 清理并重建暂存目录（仅限 staging/<id> 内，防路径注入）。
  if (!isInside(stagingRootDir, stagingDir)) return fail('UNSAFE_PATH', 'staging path escapes staging root')
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    fs.mkdirSync(stagingRootDir, { recursive: true })
  } catch (error) {
    return fail('STAGING_FAILED', `cannot prepare staging dir: ${String(error?.message ?? error)}`)
  }
  const cloneArgs = [
    '-c', 'advice.detachedHead=false',
    '-c', 'protocol.ext.allow=never',
    '-c', 'protocol.fd.allow=never',
    'clone', '--quiet', '--no-checkout', '--', repo, stagingDir,
  ]
  const clone = runGit(cloneArgs, { opts })
  if (!clone.ok) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* best effort */ }
    return fail(clone.code, clone.error, { stage: 'clone' })
  }
  const resolved = resolveStagedRef(stagingDir, ref, opts)
  if (!resolved.ok) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* best effort */ }
    return fail(resolved.code, resolved.error, { stage: 'ref' })
  }
  const checkout = runGit(['-c', 'advice.detachedHead=false', '-C', stagingDir, 'checkout', '--quiet', '--detach', resolved.commit], { opts })
  if (!checkout.ok) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* best effort */ }
    return fail(checkout.code, checkout.error, { stage: 'checkout' })
  }
  const head = runGit(['-C', stagingDir, 'rev-parse', 'HEAD'], { opts, timeoutMs: 20000 })
  if (!head.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(head.stdout.trim())) {
    return fail('GIT_FAILED', `cannot read cloned HEAD: ${head.error ?? 'unexpected output'}`, { stage: 'rev-parse' })
  }
  const commit = head.stdout.trim().toLowerCase()
  if (looksLikeCommit(resolved.commit) && commit !== resolved.commit) {
    return fail('GIT_FAILED', `checked out commit ${commit} does not match resolved ${resolved.commit}`, { stage: 'verify' })
  }
  return { ok: true, commit }
}

function looksLikeCommit(s) {
  return typeof s === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(s)
}

/** 把 subdir 解析到仓库内的真实目录；拒绝 '..'、绝对路径与符号链接越界。 */
function resolveComponentDir(repoRoot, subdir) {
  const subRes = validateSubdir(subdir)
  if (!subRes.ok) return { ok: false, code: 'INVALID_SUBDIR', error: subRes.error }
  const normalized = subRes.value
  const rootAbs = path.resolve(repoRoot)
  const candidate = normalized ? path.resolve(rootAbs, ...normalized.split('/')) : rootAbs
  if (candidate !== rootAbs && !isInside(rootAbs, candidate)) return { ok: false, code: 'SUBDIR_ESCAPE', error: 'subdir escapes repository root' }
  const firstSeg = normalized.split('/')[0]
  if (firstSeg === '.git') return { ok: false, code: 'INVALID_SUBDIR', error: 'subdir must not point into .git' }
  let realRoot
  let realCandidate
  try { realRoot = fs.realpathSync(rootAbs); realCandidate = fs.realpathSync(candidate) }
  catch { return { ok: false, code: 'SUBDIR_NOT_FOUND', error: `subdir does not exist in staged repository: ${normalized || '.'}` } }
  if (realCandidate !== realRoot && !isInside(realRoot, realCandidate)) {
    return { ok: false, code: 'SUBDIR_ESCAPE', error: 'subdir resolves outside repository root (symlink escape)' }
  }
  if (!isDirectory(realCandidate)) return { ok: false, code: 'SUBDIR_NOT_FOUND', error: 'subdir is not a directory' }
  return { ok: true, subdir: normalized, dir: realCandidate, repoRoot: realRoot }
}

// ── 技能扫描与内容哈希 ────────────────────────────────────────────────────────

function compactFindings(findings) {
  if (!Array.isArray(findings)) return []
  return findings.slice(0, 24).map(f => ({
    id: f?.id ?? f?.rule ?? null,
    category: f?.category ?? null,
    severity: f?.severity ?? null,
    weight: Number.isFinite(f?.weight) ? f.weight : null,
    message: f?.message ?? '',
    file: f?.file ?? null,
    line: Number.isFinite(f?.line) ? f.line : null,
    count: Number.isFinite(f?.count) ? f.count : 1,
  }))
}

/**
 * 技能目录确定性内容哈希（不含 mtime；跳过 .git；符号链接只哈希链接目标，不跟随）。
 * 返回 {ok, sha256, fileCount, totalBytes, symlinks}。
 */
export function hashSkillDir(dir) {
  const root = path.resolve(String(dir ?? ''))
  const items = []
  let totalBytes = 0
  let symlinks = 0
  const seenDirs = new Set()
  const walk = (abs, rel) => {
    let real = abs
    try { real = fs.realpathSync(abs) } catch { /* keep abs */ }
    if (seenDirs.has(real)) return
    seenDirs.add(real)
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (e.name === '.git') continue
      const p = path.join(abs, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) {
        let target = ''
        try { target = fs.readlinkSync(p) } catch { target = '' }
        items.push({ rel: r, kind: 'L', value: target })
        symlinks++
        continue
      }
      if (e.isDirectory()) { walk(p, r); continue }
      if (e.isFile()) {
        const buf = fs.readFileSync(p)
        totalBytes += buf.length
        // 文本文件把 CRLF 归一为 LF：避免 Windows core.autocrlf 检出差异导致同一提交的清单哈希漂移。
        let content = buf
        if (!buf.includes(0)) {
          const text = buf.toString('utf8')
          if (text.includes('\r\n')) content = Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8')
        }
        items.push({ rel: r, kind: 'F', value: sha256Hex(content) })
      }
    }
  }
  walk(root, '')
  items.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const h = crypto.createHash('sha256')
  h.update('DSH_SKILL_DIR_V1\n')
  for (const it of items) h.update(`${it.kind}\0${it.rel}\0${it.value}\n`)
  h.update(`COUNT\0${items.length}\0`)
  return { ok: true, sha256: h.digest('hex'), fileCount: items.length - symlinks, totalFiles: items.length, totalBytes, symlinks }
}

/**
 * 扫描 componentDir 下一层所有含 SKILL.md 的技能目录（不跟随符号链接目录，不读外部 SKILL.md）。
 * 每个技能用 guard.scanSkillDir 做静态扫描；invalid frontmatter 只记录不丢弃（不因此判 block）。
 */
function inspectComponentSkills(componentDir) {
  let entries
  try { entries = fs.readdirSync(componentDir, { withFileTypes: true }) } catch (error) {
    return { ok: false, code: 'SCAN_FAILED', error: `cannot read component dir: ${String(error?.message ?? error)}`, skills: [], warnings: [] }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const skills = []
  const warnings = []
  for (const e of entries) {
    if (!e.isDirectory() || e.name === '.git') continue
    const dir = path.join(componentDir, e.name)
    let st
    try { st = fs.lstatSync(dir) } catch { continue }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    // 目录本身必须在 componentDir 真实路径内
    try {
      if (!isInside(fs.realpathSync(componentDir), fs.realpathSync(dir))) { warnings.push({ code: 'SYMLINK_ESCAPE', dirName: e.name }); continue }
    } catch { continue }
    const skillFile = path.join(dir, 'SKILL.md')
    let sfStat
    try { sfStat = fs.lstatSync(skillFile) } catch { continue }
    if (sfStat.isSymbolicLink() || !sfStat.isFile()) {
      if (sfStat.isSymbolicLink()) warnings.push({ code: 'SYMLINK_SKILL_FILE', dirName: e.name, message: 'SKILL.md is a symlink; skill skipped' })
      continue
    }
    let text
    try { text = fs.readFileSync(skillFile, 'utf8') } catch { continue }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const fm = parseSkillFrontmatter(text)
    const name = fm.ok ? fm.name : e.name
    let scan
    try { scan = scanSkillDir(dir, name) } catch (error) {
      scan = { verdict: 'block', riskScore: 100, findings: [{ id: 'scan_failed', rule: 'scan_failed', category: 'context', severity: 'critical', weight: 80, message: `静态扫描失败：${String(error?.message ?? error)}`, file: 'SKILL.md', line: null, count: 1 }] }
    }
    let hash
    try { hash = hashSkillDir(dir) } catch (error) {
      hash = { ok: false, sha256: null, fileCount: 0, totalBytes: 0, symlinks: 0, error: String(error?.message ?? error) }
    }
    if (!hash.ok) {
      // 无法完整计算内容哈希时按 block 处理，避免把不可信内容写入清单/状态。
      scan = { ...scan, verdict: 'block', riskScore: Math.max(100, scan.riskScore ?? 0), findings: [{ id: 'hash_failed', rule: 'hash_failed', category: 'context', severity: 'critical', weight: 80, message: `技能目录哈希失败：${hash.error ?? 'unknown'}`, file: 'SKILL.md', line: null, count: 1 }, ...(scan.findings ?? [])] }
    }
    skills.push({
      name,
      dirName: e.name,
      relPath: e.name,
      description: fm.ok ? fm.description : '',
      valid: fm.ok,
      invalid: fm.ok ? null : fm.error,
      sha256: sha256Text(text.replace(/\r\n/g, '\n')),
      dirSha256: hash.sha256,
      fileCount: hash.fileCount,
      totalBytes: hash.totalBytes,
      symlinks: hash.symlinks,
      verdict: scan.verdict,
      riskScore: scan.riskScore,
      findings: compactFindings(scan.findings),
    })
    if (skills.length > MAX_SKILLS_PER_SOURCE) {
      return { ok: false, code: 'TOO_MANY_SKILLS', error: `source contains more than ${MAX_SKILLS_PER_SOURCE} skills`, skills: [], warnings }
    }
  }
  return { ok: true, skills, warnings }
}

function skillStateView(skill) {
  return {
    name: skill.name, dirName: skill.dirName,
    sha256: skill.sha256, dirSha256: skill.dirSha256,
    verdict: skill.verdict, riskScore: skill.riskScore,
    ...(skill.description ? { description: skill.description } : {}),
    valid: skill.valid !== false,
  }
}

function skillBrief(skill) {
  return {
    name: skill.name, dirName: skill.dirName, verdict: skill.verdict, riskScore: skill.riskScore,
  }
}

// ── 清单构建、规范序列化与 Ed25519 签名 ──────────────────────────────────────

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      out[key] = canonicalValue(value[key])
    }
    return out
  }
  return value
}

/** 稳定 JSON（对象键递归排序、数组保持顺序），用于摘要与签名载荷。 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value))
}

function manifestBody(manifest) {
  const body = { ...manifest }
  delete body.digest
  delete body.signature
  delete body.signatureAlgorithm
  return body
}

/** 计算清单 digest：对除 digest/signature/signatureAlgorithm 外的规范化 JSON 取 SHA-256。 */
export function computeManifestDigest(manifest) {
  if (!isPlainObject(manifest)) throw new TypeError('computeManifestDigest requires a manifest object')
  return sha256Hex(Buffer.from(canonicalJson(manifestBody(manifest)), 'utf8'))
}

function parseJsonInput(input, label) {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) throw new TypeError(`${label}: empty input`)
    // 既接受 JSON 文本，也接受 JSON 文件路径
    if (trimmed.startsWith('{')) return JSON.parse(trimmed)
    const raw = fs.readFileSync(trimmed, 'utf8')
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
  }
  if (Buffer.isBuffer(input)) return JSON.parse(input.toString('utf8'))
  if (isPlainObject(input)) return input
  throw new TypeError(`${label}: expected object, JSON string, or file path`)
}

/**
 * 构建技能来源清单。
 * 可传：component 目录路径（扫描其下一层技能）、plan 结果/技能数组、或 { skills:[...] }。
 * opts: { sourceId|id, commit, subdir }。返回带 digest 的清单对象（未签名）。
 */
export function buildManifest(input, opts = {}) {
  let rawSkills
  let base = {}
  if (typeof input === 'string') {
    if (isDirectory(input)) {
      const inspected = inspectComponentSkills(input)
      if (!inspected.ok) throw new Error(inspected.error)
      rawSkills = inspected.skills.map(s => ({
        name: s.name, dir: s.dirName, sha256: s.dirSha256, skillSha256: s.sha256,
      }))
    } else {
      rawSkills = parseJsonInput(input, 'buildManifest').skills
      base = parseJsonInput(input, 'buildManifest')
    }
  } else if (Array.isArray(input)) {
    rawSkills = input
  } else if (isPlainObject(input)) {
    base = input
    rawSkills = input.skills
  } else {
    throw new TypeError('buildManifest: expected directory, skills array, or object with skills')
  }
  if (!Array.isArray(rawSkills)) throw new TypeError('buildManifest: skills must be an array')
  const skills = []
  const seenDirs = new Set()
  for (const raw of rawSkills) {
    if (!isPlainObject(raw)) throw new TypeError('buildManifest: skill entry must be an object')
    const dir = String(raw.dir ?? raw.dirName ?? raw.relPath ?? raw.path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!dir || dir.includes('..') || dir.startsWith('/')) throw new TypeError('buildManifest: invalid skill dir')
    if (seenDirs.has(dir)) throw new TypeError(`buildManifest: duplicate skill dir ${dir}`)
    seenDirs.add(dir)
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : dir
    const dirHash = typeof raw.dirSha256 === 'string' && raw.dirSha256
      ? raw.dirSha256
      : (typeof raw.sha256 === 'string' && raw.sha256 ? raw.sha256 : '')
    if (!dirHash) throw new TypeError(`buildManifest: skill ${dir} missing sha256`)
    const entry = { name, dir, sha256: dirHash }
    if (typeof raw.skillSha256 === 'string' && raw.skillSha256) entry.skillSha256 = raw.skillSha256
    else if (typeof raw.dirSha256 === 'string' && typeof raw.sha256 === 'string' && raw.sha256) entry.skillSha256 = raw.sha256
    skills.push(entry)
  }
  skills.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
  const sourceId = opts.sourceId ?? opts.id ?? base.sourceId ?? base.id ?? null
  const commit = opts.commit ?? base.commit ?? null
  const subdirRaw = opts.subdir ?? base.subdir ?? ''
  const subRes = validateSubdir(subdirRaw)
  if (!subRes.ok) throw new Error(`buildManifest: ${subRes.error}`)
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    kind: MANIFEST_KIND,
    ...(sourceId ? { sourceId: String(sourceId) } : {}),
    ...(commit ? { commit: String(commit) } : {}),
    ...(subRes.value ? { subdir: subRes.value } : {}),
    skills,
  }
  manifest.digest = computeManifestDigest(manifest)
  return manifest
}

function assertEd25519Key(key, kind) {
  if (!key || key.asymmetricKeyType !== 'ed25519') throw new Error(`${kind} is not an Ed25519 key`)
  return key
}

function publicKeyFromRaw(raw32) {
  return assertEd25519Key(crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw32]), format: 'der', type: 'spki' }), 'publicKey')
}

function decodeFlexibleKeyBytes(text) {
  const compact = text.replace(/^0x/i, '').replace(/\s+/g, '')
  if (/^[0-9a-fA-F]+$/.test(compact) && compact.length % 2 === 0) return Buffer.from(compact, 'hex')
  const b64 = compact.replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('not valid hex or base64 key encoding')
  return Buffer.from(b64, 'base64')
}

/** 解析 Ed25519 公钥：PEM、PEM 文本的 base64、DER(base64/hex)、原始 32 字节(base64/hex) 或 KeyObject。 */
export function normalizeEd25519PublicKey(input) {
  if (isPlainObject(input) && input.type === 'public') return assertEd25519Key(input, 'publicKey')
  if (typeof input !== 'string') throw new TypeError('publicKey must be a PEM/base64/hex string or KeyObject')
  let s = input.trim()
  if (!s) throw new Error('publicKey is empty')
  if (/-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/.test(s)) {
    return assertEd25519Key(crypto.createPublicKey({ key: s.replace(/\\n/g, '\n'), format: 'pem' }), 'publicKey')
  }
  const compact = s.replace(/^0x/i, '').replace(/\s+/g, '')
  if (/^[0-9a-fA-F]{64}$/.test(compact)) return publicKeyFromRaw(Buffer.from(compact, 'hex'))
  let buf
  try { buf = decodeFlexibleKeyBytes(s) } catch (error) { throw new Error(`invalid Ed25519 publicKey: ${String(error?.message ?? error)}`) }
  if (buf.length === 32) return publicKeyFromRaw(buf)
  const asText = buf.toString('utf8')
  if (/-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/.test(asText)) {
    try { return assertEd25519Key(crypto.createPublicKey({ key: asText, format: 'pem' }), 'publicKey') } catch { /* fallthrough */ }
  }
  try { return assertEd25519Key(crypto.createPublicKey({ key: buf, format: 'der', type: 'spki' }), 'publicKey') }
  catch (error) { throw new Error(`invalid Ed25519 publicKey: ${String(error?.message ?? error)}`) }
}

/** 解析 Ed25519 私钥：KeyObject、PEM、PEM 的 base64、PKCS8 DER(base64/hex)。 */
export function normalizeEd25519PrivateKey(input) {
  if (isPlainObject(input) && input.type === 'private') return assertEd25519Key(input, 'privateKey')
  if (typeof input !== 'string') throw new TypeError('privateKey must be a PEM/base64/hex string or KeyObject')
  const s = input.trim()
  if (!s) throw new Error('privateKey is empty')
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(s)) {
    return assertEd25519Key(crypto.createPrivateKey({ key: s.replace(/\\n/g, '\n'), format: 'pem' }), 'privateKey')
  }
  let buf
  try { buf = decodeFlexibleKeyBytes(s) } catch (error) { throw new Error(`invalid Ed25519 privateKey: ${String(error?.message ?? error)}`) }
  const asText = buf.toString('utf8')
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(asText)) {
    try { return assertEd25519Key(crypto.createPrivateKey({ key: asText, format: 'pem' }), 'privateKey') } catch { /* fallthrough */ }
  }
  try { return assertEd25519Key(crypto.createPrivateKey({ key: buf, format: 'der', type: 'pkcs8' }), 'privateKey') }
  catch (error) { throw new Error(`invalid Ed25519 privateKey: ${String(error?.message ?? error)}`) }
}

function publicKeyFingerprint(key) {
  try {
    const der = key.export({ format: 'der', type: 'spki' })
    return sha256Hex(der).slice(0, 32)
  } catch { return null }
}

/**
 * 用 Ed25519 私钥签名清单：对去掉 signature/signatureAlgorithm 后的规范化 JSON 签名（含 digest）。
 * 返回新对象（不修改入参），signature 为 base64。digest 缺失时自动计算。
 */
export function signManifest(manifest, privateKey) {
  const doc = parseJsonInput(manifest, 'signManifest')
  if (!isPlainObject(doc)) throw new TypeError('signManifest: manifest must be an object')
  const key = normalizeEd25519PrivateKey(privateKey)
  const base = { ...doc }
  delete base.signature
  delete base.signatureAlgorithm
  if (typeof base.digest !== 'string' || !base.digest) base.digest = computeManifestDigest(base)
  const payload = Buffer.from(canonicalJson(base), 'utf8')
  const signature = crypto.sign(null, payload, key).toString('base64')
  return { ...base, signatureAlgorithm: 'ed25519', signature }
}

/**
 * 校验清单 Ed25519 签名与 digest。
 * 返回 {ok, valid, status, algorithm, digest, keyFingerprint?, reason?}。
 * status: verified | missing-signature | missing-public-key | invalid-public-key | invalid-signature |
 *         digest-mismatch | invalid-manifest | unsupported-algorithm
 */
export function verifyManifestSignature(manifest, publicKey, opts = {}) {
  let doc
  try { doc = parseJsonInput(manifest, 'verifyManifestSignature') } catch (error) {
    return { ok: false, valid: false, status: 'invalid-manifest', algorithm: 'ed25519', reason: `invalid manifest: ${String(error?.message ?? error)}` }
  }
  if (!isPlainObject(doc)) return { ok: false, valid: false, status: 'invalid-manifest', algorithm: 'ed25519', reason: 'manifest is not an object' }
  const computedDigest = (() => { try { return computeManifestDigest(doc) } catch { return null } })()
  if (typeof doc.digest === 'string' && doc.digest && doc.digest !== computedDigest) {
    return { ok: false, valid: false, status: 'digest-mismatch', algorithm: 'ed25519', digest: doc.digest, computedDigest, reason: 'manifest digest does not match manifest content' }
  }
  const algRaw = doc.signatureAlgorithm ?? (isPlainObject(doc.signature) ? doc.signature.algorithm : undefined) ?? opts.signatureAlgorithm
  if (typeof algRaw === 'string' && algRaw.trim() && algRaw.trim().toLowerCase() !== 'ed25519') {
    return { ok: false, valid: false, status: 'unsupported-algorithm', algorithm: algRaw, reason: `unsupported signature algorithm: ${algRaw}` }
  }
  let signature = ''
  if (typeof doc.signature === 'string') signature = doc.signature.trim()
  else if (isPlainObject(doc.signature) && typeof doc.signature.value === 'string') signature = doc.signature.value.trim()
  else if (typeof doc.signature === 'string') signature = doc.signature.trim()
  if (!signature && typeof opts.signature === 'string') signature = opts.signature.trim()
  if (!signature) {
    return { ok: false, valid: false, status: 'missing-signature', algorithm: 'ed25519', digest: doc.digest ?? computedDigest, reason: 'manifest has no Ed25519 signature' }
  }
  if (!publicKey) {
    return { ok: false, valid: false, status: 'missing-public-key', algorithm: 'ed25519', digest: doc.digest ?? computedDigest, reason: 'publicKey is required to verify the manifest signature' }
  }
  let key
  try { key = normalizeEd25519PublicKey(publicKey) } catch (error) {
    return { ok: false, valid: false, status: 'invalid-public-key', algorithm: 'ed25519', digest: doc.digest ?? computedDigest, reason: String(error?.message ?? error) }
  }
  let sigBuf
  try {
    const compact = signature.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) throw new Error('signature is not valid base64')
    sigBuf = Buffer.from(compact, 'base64')
  } catch (error) {
    return { ok: false, valid: false, status: 'invalid-signature', algorithm: 'ed25519', digest: doc.digest ?? computedDigest, reason: `malformed signature: ${String(error?.message ?? error)}` }
  }
  if (sigBuf.length !== 64) {
    return { ok: false, valid: false, status: 'invalid-signature', algorithm: 'ed25519', digest: doc.digest ?? computedDigest, reason: 'Ed25519 signature must be 64 bytes' }
  }
  const base = { ...doc }
  delete base.signature
  delete base.signatureAlgorithm
  let valid = false
  try { valid = crypto.verify(null, Buffer.from(canonicalJson(base), 'utf8'), key, sigBuf) } catch { valid = false }
  if (!valid) {
    return { ok: false, valid: false, status: 'invalid-signature', algorithm: 'ed25519', digest: doc.digest ?? computedDigest, reason: 'Ed25519 signature verification failed' }
  }
  return {
    ok: true, valid: true, status: 'verified', algorithm: 'ed25519',
    digest: doc.digest ?? computedDigest,
    keyFingerprint: publicKeyFingerprint(key),
  }
}

// ── 清单文件检查与签名策略 ────────────────────────────────────────────────────

function readSmallFile(file, maxBytes) {
  const st = fs.lstatSync(file)
  if (!st.isFile()) throw new Error('not a regular file')
  if (st.size > maxBytes) throw new Error('file exceeds size limit')
  return fs.readFileSync(file, 'utf8')
}

/**
 * 读取并校验 componentDir 下的 skill-manifest.json（可选 .sig）以及签名策略。
 * 返回 {ok, manifest, signature, issues}：ok=false 表示应拒绝应用（issues[0].code 为原因）。
 */
function evaluateComponentManifest({ componentDir, repoRoot, skills, source, id, subdir }) {
  // 清单优先取组件根（subdir 指向目录）；组件根没有时回退仓库根清单（便于 monorepo 单清单）。
  const localManifest = path.join(componentDir, MANIFEST_FILENAME)
  const rootManifest = repoRoot && path.resolve(repoRoot) !== path.resolve(componentDir)
    ? path.join(repoRoot, MANIFEST_FILENAME)
    : null
  let manifestPath = localManifest
  if (!fs.existsSync(localManifest) && rootManifest && fs.existsSync(rootManifest)) manifestPath = rootManifest
  const sigPath = `${manifestPath}.sig`
  const manifestRelPath = repoRoot && isInsideOrSame(repoRoot, manifestPath)
    ? path.relative(repoRoot, manifestPath).replace(/\\/g, '/') || MANIFEST_FILENAME
    : MANIFEST_FILENAME
  const required = source.requireSignature === true
  const publicKeyRaw = typeof source.publicKey === 'string' ? source.publicKey.trim() : ''
  const issues = []
  const sigIssue = (code, status, reason) => {
    const sig = {
      required, present: false, verified: false, status, algorithm: null,
      ...(publicKeyRaw ? { publicKeyConfigured: true } : {}), reason,
    }
    issues.push({ code, message: reason })
    return { ok: false, code, error: reason, manifest: null, signature: sig, issues }
  }
  if (required && !publicKeyRaw) {
    return sigIssue('SIGNATURE_CONFIG', 'config-missing-key', 'requireSignature is true but publicKey is not configured')
  }
  let pubKey = null
  if (publicKeyRaw) {
    try { pubKey = normalizeEd25519PublicKey(publicKeyRaw) } catch (error) {
      const reason = `configured publicKey is invalid: ${String(error?.message ?? error)}`
      return sigIssue('INVALID_PUBLIC_KEY', 'invalid-public-key', reason)
    }
  }
  const manifestExists = fs.existsSync(manifestPath)
  const sigFileExists = fs.existsSync(sigPath)
  if (!manifestExists) {
    if (sigFileExists) {
      return sigIssue('MANIFEST_INVALID', 'invalid-manifest', `${MANIFEST_SIGNATURE_FILENAME} exists without ${MANIFEST_FILENAME}`)
    }
    if (required) return sigIssue('SIGNATURE_REQUIRED', 'missing', `requireSignature is true but ${MANIFEST_FILENAME} is missing`)
    const signature = { required, present: false, verified: false, status: 'absent', algorithm: null, ...(publicKeyRaw ? { publicKeyConfigured: true } : {}) }
    return { ok: true, manifest: null, signature, issues: [] }
  }

  // 读取并解析清单
  let manifest
  try {
    const raw = readSmallFile(manifestPath, MAX_MANIFEST_BYTES)
    manifest = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
    if (!isPlainObject(manifest)) throw new Error('manifest root must be an object')
  } catch (error) {
    return sigIssue('MANIFEST_INVALID', 'invalid-manifest', `${MANIFEST_FILENAME} is invalid: ${String(error?.message ?? error)}`)
  }
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    return sigIssue('MANIFEST_INVALID', 'invalid-manifest', `unsupported manifest schemaVersion: ${manifest.schemaVersion}`)
  }
  if (manifest.kind !== undefined && manifest.kind !== MANIFEST_KIND) {
    return sigIssue('MANIFEST_INVALID', 'invalid-manifest', `unexpected manifest kind: ${manifest.kind}`)
  }
  if (manifest.sourceId !== undefined && manifest.sourceId !== id) {
    return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `manifest sourceId (${manifest.sourceId}) does not match source id (${id})`)
  }
  if (manifest.subdir !== undefined) {
    const msub = validateSubdir(manifest.subdir)
    if (!msub.ok || msub.value !== (subdir || '')) {
      return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `manifest subdir (${String(manifest.subdir)}) does not match source subdir (${subdir || ''})`)
    }
  }
  const digestOk = typeof manifest.digest === 'string' && manifest.digest
    ? manifest.digest === computeManifestDigest(manifest)
    : false
  if (typeof manifest.digest === 'string' && manifest.digest && !digestOk) {
    return sigIssue('MANIFEST_INVALID', 'digest-mismatch', 'manifest digest does not match its content')
  }
  // 清单与暂存内容的绑定校验（0.5.0 评审 M5）：签名清单必须声明完整 skills 数组；
  // 省略 skills 不能再被当作“已验证内容绑定”，否则可以拿合法密钥签一个空壳清单绕过供应链校验。
  let skillsMatch = false
  if (!Array.isArray(manifest.skills)) {
    return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', 'manifest must declare a skills array bound to staged content')
  }
  {
    const byDir = new Map()
    for (const entry of manifest.skills) {
      if (!isPlainObject(entry)) return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', 'manifest skill entry must be an object')
      const dir = typeof entry.dir === 'string' ? entry.dir : (typeof entry.path === 'string' ? entry.path : '')
      if (!dir || dir.includes('/') || dir.includes('\\') || dir === '..' || dir === '.') {
        return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `invalid manifest skill dir: ${String(dir)}`)
      }
      if (byDir.has(dir)) return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `duplicate manifest skill dir: ${dir}`)
      if (typeof entry.sha256 !== 'string' || !entry.sha256) return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `manifest skill ${dir} missing sha256`)
      byDir.set(dir, entry)
    }
    if (byDir.size !== skills.length) {
      return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `manifest lists ${byDir.size} skills but staged source contains ${skills.length}`)
    }
    for (const skill of skills) {
      const entry = byDir.get(skill.dirName)
      if (!entry) return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `staged skill ${skill.dirName} is not listed in manifest`)
      if (entry.sha256 !== skill.dirSha256) {
        return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `staged skill ${skill.dirName} content hash does not match the manifest`)
      }
      if (typeof entry.skillSha256 === 'string' && entry.skillSha256 !== skill.sha256) {
        return sigIssue('MANIFEST_INVALID', 'manifest-mismatch', `staged skill ${skill.dirName} SKILL.md hash does not match the manifest`)
      }
    }
    skillsMatch = true
  }

  // 读取外部签名（若存在）：.sig 可以是纯 base64 文本、JSON {signature}、或清单内 signature 字段
  let externalSig = ''
  let signaturePresent = typeof manifest.signature === 'string' && Boolean(manifest.signature.trim())
  if (!signaturePresent && isPlainObject(manifest.signature) && typeof manifest.signature.value === 'string' && manifest.signature.value.trim()) {
    signaturePresent = true
  }
  if (sigFileExists) {
    try {
      const sigText = readSmallFile(sigPath, MAX_SIG_BYTES).trim()
      if (sigText.startsWith('{')) {
        const parsed = JSON.parse(sigText)
        if (isPlainObject(parsed) && typeof parsed.signature === 'string') externalSig = parsed.signature.trim()
      } else {
        externalSig = sigText
      }
      if (externalSig) signaturePresent = true
    } catch (error) {
      return sigIssue('MANIFEST_INVALID', 'invalid-signature', `${MANIFEST_SIGNATURE_FILENAME} is invalid: ${String(error?.message ?? error)}`)
    }
  }

  const manifestInfo = {
    present: true,
    path: manifestRelPath,
    schemaVersion: manifest.schemaVersion ?? MANIFEST_SCHEMA_VERSION,
    kind: manifest.kind ?? MANIFEST_KIND,
    sourceId: manifest.sourceId ?? null,
    digest: typeof manifest.digest === 'string' && manifest.digest ? manifest.digest : computeManifestDigest(manifest),
    digestVerified: Boolean(digestOk),
    skillsMatch,
    signed: signaturePresent,
    signatureAlgorithm: (typeof manifest.signatureAlgorithm === 'string' && manifest.signatureAlgorithm) || (signaturePresent ? 'ed25519' : null),
    skills: Array.isArray(manifest.skills) ? manifest.skills.map(e => ({
      name: typeof e.name === 'string' ? e.name : null,
      dir: String(e.dir ?? e.path ?? ''),
      sha256: String(e.sha256 ?? ''),
    })) : null,
  }

  const baseSig = {
    required, present: signaturePresent, verified: false,
    status: 'unsigned', algorithm: signaturePresent ? (manifestInfo.signatureAlgorithm || 'ed25519') : null,
    ...(publicKeyRaw ? { publicKeyConfigured: true } : {}),
  }

  if (!signaturePresent) {
    if (required) {
      return sigIssue('SIGNATURE_REQUIRED', 'missing', `requireSignature is true but ${MANIFEST_FILENAME} has no signature`)
    }
    // 未配置公钥或无签名：可应用，但如实记录未验证
    return { ok: true, manifest: manifestInfo, signature: { ...baseSig, status: publicKeyRaw ? 'unsigned' : 'absent' }, issues: [] }
  }

  if (!pubKey) {
    // requireSignature 已在前面拦截；这里只是配置了签名但未配置公钥可验证时如实记录
    if (required) return sigIssue('SIGNATURE_CONFIG', 'config-missing-key', 'requireSignature is true but publicKey is not configured')
    return { ok: true, manifest: manifestInfo, signature: { ...baseSig, status: 'unverified', reason: 'no publicKey configured; signature was not verified' }, issues: [] }
  }

  const verified = verifyManifestSignature(manifest, publicKeyRaw, { signature: externalSig || undefined })
  if (!verified.valid) {
    const reason = verified.reason || `manifest signature verification failed (${verified.status})`
    // 配置了公钥时，缺失/坏签名一律拒绝；未强制要求且清单根本没签名的情况已在上面放行。
    return sigIssue('SIGNATURE_INVALID', verified.status === 'missing-signature' ? 'missing' : verified.status, reason)
  }
  if (verified.digest && manifestInfo.digest && verified.digest !== manifestInfo.digest) {
    return sigIssue('MANIFEST_INVALID', 'digest-mismatch', 'verified digest does not match manifest digest')
  }
  return {
    ok: true,
    manifest: manifestInfo,
    signature: {
      ...baseSig, verified: true, status: 'verified', algorithm: 'ed25519',
      digest: verified.digest ?? manifestInfo.digest,
      ...(verified.keyFingerprint ? { keyFingerprint: verified.keyFingerprint } : {}),
    },
    issues: [],
  }
}

// ── 状态读写 ──────────────────────────────────────────────────────────────────

function emptyStateDoc() {
  return { schemaVersion: STATE_SCHEMA_VERSION, updatedAt: null, sources: {} }
}

function readStateDoc(home, statePathOpt) {
  const file = statePathOpt ? path.resolve(statePathOpt) : path.join(routerDir(home), SOURCES_STATE_FILENAME)
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch { return { file, doc: emptyStateDoc(), exists: false, corrupted: false } }
  try {
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
    if (!isPlainObject(parsed)) return { file, doc: emptyStateDoc(), exists: true, corrupted: true }
    const doc = emptyStateDoc()
    doc.updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
    if (isPlainObject(parsed.sources)) doc.sources = parsed.sources
    return { file, doc, exists: true, corrupted: false }
  } catch {
    return { file, doc: emptyStateDoc(), exists: true, corrupted: true }
  }
}

/**
 * 读取 sources-state.json。
 * - loadSourceState({home, id, statePath}) / loadSourceState(home, id)：返回该来源状态或 null
 * - 省略 id：返回 { schemaVersion, updatedAt, sources, corrupted? }
 */
export function loadSourceState(input = {}, maybeId) {
  let opts
  if (typeof input === 'string' && typeof maybeId === 'string') opts = { home: input, id: maybeId }
  else if (typeof input === 'string') return readStateDoc(normalizeHome(input)).doc
  else opts = isPlainObject(input) ? input : {}
  const home = normalizeHome(opts.home)
  const statePathOpt = typeof opts.statePath === 'string' && opts.statePath.trim() ? opts.statePath.trim() : undefined
  const { doc, corrupted } = readStateDoc(home, statePathOpt)
  if (typeof opts.id === 'string' && opts.id.trim()) {
    return doc.sources[opts.id.trim()] ?? null
  }
  return corrupted ? { ...doc, corrupted: true } : doc
}

// ── 源选择与校验 ──────────────────────────────────────────────────────────────

function loadSyncConfig(home, opts) {
  const configOpts = { home }
  if (typeof opts.configPath === 'string' && opts.configPath.trim()) configOpts.path = opts.configPath
  if (isPlainObject(opts.config)) configOpts.config = opts.config
  return loadSourcesConfig(configOpts)
}

function normalizeExplicitSource(raw) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const pick = (...keys) => {
    for (const k of keys) if (typeof raw[k] === 'string' && raw[k].trim()) return raw[k].trim()
    return ''
  }
  return {
    id,
    repo: pick('repo', 'url'),
    ref: pick('ref', 'branch', 'tag') || 'HEAD',
    subdir: typeof raw.subdir === 'string' ? raw.subdir.trim() : '',
    trust: typeof raw.trust === 'string' && raw.trust.trim() ? raw.trust.trim().toLowerCase() : 'unknown',
    enabled: raw.enabled !== false && raw.disabled !== true,
    publicKey: pick('publicKey', 'public_key'),
    requireSignature: raw.requireSignature === true || raw.require_signature === true,
  }
}

function selectSource(home, opts, { requireEnabled = true } = {}) {
  let source = null
  let candidates = []
  if (isPlainObject(opts.source)) {
    source = normalizeExplicitSource(opts.source)
  } else {
    const config = loadSyncConfig(home, opts)
    candidates = Array.isArray(config.remoteSources) ? config.remoteSources : []
    const wanted = typeof opts.id === 'string' ? opts.id.trim() : ''
    if (wanted) {
      source = candidates.find(s => s.id === wanted)
      if (!source) {
        const ci = candidates.filter(s => s.id.toLowerCase() === wanted.toLowerCase())
        if (ci.length === 1) source = ci[0]
      }
      if (!source) return fail('SOURCE_NOT_FOUND', `remote source not found in sources.json: ${wanted}`, { available: candidates.map(s => s.id) })
    } else {
      const enabled = candidates.filter(s => s.enabled)
      if (enabled.length === 0) {
        if (candidates.length > 0) return fail('SOURCE_DISABLED', 'all remote sources are disabled; specify none available')
        return fail('SOURCE_NOT_FOUND', 'no remoteSources configured in sources.json')
      }
      if (enabled.length > 1) return fail('SOURCE_AMBIGUOUS', 'multiple remote sources configured; pass id', { available: enabled.map(s => s.id) })
      source = enabled[0]
    }
  }
  if (!source) return fail('SOURCE_INVALID', 'source definition is not an object')
  const id = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : source.id
  if (id && source.id && id.toLowerCase() !== source.id.toLowerCase() && !isPlainObject(opts.source)) {
    return fail('SOURCE_NOT_FOUND', `remote source id mismatch: ${id}`)
  }
  if (!isValidRemoteId(source.id)) return fail('INVALID_ID', `invalid remote source id: ${String(source.id)}`)
  if (requireEnabled && source.enabled === false) return fail('SOURCE_DISABLED', `remote source is disabled: ${source.id}`)
  const validated = validateSourceDefinition(source, source.id)
  if (!validated.ok) return { ...validated, source, id: source.id }
  return { ok: true, source, id: source.id, repo: validated.repo, ref: validated.ref, subdir: validated.subdir }
}

function buildDiff(previousSkills, previousCommit, stagedSkills, commit) {
  const prevMap = new Map()
  for (const s of previousSkills ?? []) {
    const key = s.dirName ?? s.name
    if (key) prevMap.set(key, s)
  }
  const added = []
  const changed = []
  const unchanged = []
  const seen = new Set()
  for (const s of stagedSkills) {
    const prev = prevMap.get(s.dirName)
    if (!prev) {
      added.push(skillBrief(s))
    } else {
      const prevHash = prev.dirSha256 ?? prev.sha256 ?? null
      if (prevHash && prevHash === s.dirSha256) unchanged.push(skillBrief(s))
      else changed.push({
        ...skillBrief(s),
        previousSha256: prev.sha256 ?? null,
        sha256: s.sha256,
        previousDirSha256: prevHash,
        dirSha256: s.dirSha256,
      })
    }
    seen.add(s.dirName)
  }
  const removed = []
  for (const [key, prev] of prevMap) {
    if (seen.has(key)) continue
    removed.push({ name: prev.name ?? key, dirName: prev.dirName ?? key, ...(prev.sha256 ? { sha256: prev.sha256 } : {}) })
  }
  added.sort((a, b) => a.dirName.localeCompare(b.dirName))
  changed.sort((a, b) => a.dirName.localeCompare(b.dirName))
  removed.sort((a, b) => a.dirName.localeCompare(b.dirName))
  return {
    commit: { from: previousCommit ?? null, to: commit, changed: (previousCommit ?? null) !== commit },
    added, removed, changed, unchanged,
    counts: { added: added.length, removed: removed.length, changed: changed.length, unchanged: unchanged.length },
  }
}

// ── planSourceSync ────────────────────────────────────────────────────────────

/**
 * 计划一次远程来源同步：安全 clone 到 staging/<id>，校验 subdir，扫描全部技能，与已安装状态 diff。
 * 成功返回 {ok:true, applicable, commit, previousCommit, skills, blocked, warn, diff, manifest, signature, issues, stagingDir, ...}。
 * blocked / 签名不满足时仍返回计划详情（applicable:false，issues 说明原因）；apply 会据此拒绝。
 * 硬错误（配置无效、git 缺失/失败、ref 不存在、subdir 越界）返回 {ok:false, code, error}。
 */
export function planSourceSync(input = {}) {
  try {
    const opts = normalizeArgs(input)
    const home = normalizeHome(opts.home)
    const selected = selectSource(home, opts, { requireEnabled: true })
    if (!selected.ok) return selected
    const { source, id } = selected
    // 即使 source 定义合法，requireSignature 与 publicKey 的配合也提前提示（apply 会硬拒绝）
    const git = checkGit(opts)
    if (!git.ok) return git
    const stagingDir = stagingDirFor(home, id)
    const clone = cloneIntoStaging({ home, id, repo: selected.repo, ref: selected.ref, stagingDir, opts })
    if (!clone.ok) return { ...clone, id }
    const commit = clone.commit
    const component = resolveComponentDir(stagingDir, selected.subdir)
    if (!component.ok) return { ...component, id, stagingDir, commit }
    const inspected = inspectComponentSkills(component.dir)
    if (!inspected.ok) return { ...inspected, id, stagingDir, commit }
    const skills = inspected.skills
    const manifestEval = evaluateComponentManifest({ componentDir: component.dir, repoRoot: component.repoRoot, skills, source, id, subdir: selected.subdir })
    const stateFile = typeof opts.statePath === 'string' && opts.statePath.trim() ? opts.statePath.trim() : undefined
    const state = loadSourceState({ home, id, ...(stateFile ? { statePath: stateFile } : {}) })
    const installedDir = managedSourceDir(home, id)
    let previousSkills = Array.isArray(state?.skills) ? state.skills : null
    if (!previousSkills && isDirectory(installedDir)) {
      const inst = inspectComponentSkills(installedDir)
      previousSkills = inst.ok ? inst.skills : []
    }
    const diff = buildDiff(previousSkills ?? [], state?.commit ?? null, skills, commit)
    const blocked = skills.filter(s => s.verdict === 'block').map(s => ({ ...skillBrief(s), findings: s.findings }))
    const warn = skills.filter(s => s.verdict === 'warn').map(skillBrief)
    const issues = []
    if (blocked.length > 0) {
      issues.push({
        code: 'BLOCKED_SKILLS',
        message: `${blocked.length} skill(s) blocked by static scan: ${blocked.map(s => s.name).join(', ')}`,
        skills: blocked.map(s => s.name),
      })
    }
    if (!manifestEval.ok) {
      for (const issue of manifestEval.issues ?? []) {
        if (!issues.some(i => i.code === issue.code)) issues.push(issue)
      }
    }
    const signature = manifestEval.signature ?? null
    const manifest = manifestEval.manifest ?? null
    const scanSummary = {
      total: skills.length,
      allow: skills.filter(s => s.verdict === 'allow').length,
      warn: warn.length,
      block: blocked.length,
    }
    return {
      ok: true,
      applicable: issues.length === 0 && skills.length > 0,
      id, repo: selected.repo, ref: selected.ref, subdir: selected.subdir, trust: source.trust,
      commit, previousCommit: state?.commit ?? null,
      stagingDir, installedDir,
      skills,
      scan: scanSummary,
      blocked,
      warn,
      diff,
      manifest,
      manifestDigest: manifest?.digest ?? null,
      signature,
      issues,
      warnings: [
        ...(inspected.warnings ?? []),
        ...(skills.length === 0 ? [{ code: 'NO_SKILLS', message: 'no skill directories with SKILL.md found in source component' }] : []),
      ],
    }
  } catch (error) {
    return fail('INTERNAL', String(error?.message ?? error))
  }
}

// ── 安装/复制辅助 ─────────────────────────────────────────────────────────────

function copySkillDir(srcDir, destDir) {
  let copiedFiles = 0
  let skippedSymlinks = 0
  const seen = new Set()
  const walk = (src, dest) => {
    let real
    try { real = fs.realpathSync(src) } catch { return }
    if (seen.has(real)) return
    seen.add(real)
    fs.mkdirSync(dest, { recursive: true })
    const entries = fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (e.name === '.git') continue
      const sp = path.join(src, e.name)
      const dp = path.join(dest, e.name)
      if (e.isSymbolicLink()) { skippedSymlinks++; continue }
      if (e.isDirectory()) { walk(sp, dp); continue }
      if (e.isFile()) {
        fs.copyFileSync(sp, dp)
        copiedFiles++
      }
    }
  }
  walk(srcDir, destDir)
  return { copiedFiles, skippedSymlinks }
}

function readBackupState(backupDir) {
  try {
    const raw = fs.readFileSync(path.join(backupDir, 'state.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : null
  } catch { return null }
}

// ── applySourceSync ───────────────────────────────────────────────────────────

/**
 * 应用已 staged 的来源（必须先 planSourceSync）。confirmCommit 必须是计划返回的完整 commit。
 * 任何 block 技能 / requireSignature 缺失或坏签名 / 清单内容不符都会拒绝且不触碰旧安装。
 * 流程：构建 incoming → 旧安装移到 backups/<id>/<backupId>/skills → rename incoming→sources/<id>
 *       → 原子写 sources-state.json；任一步失败回滚旧目录。
 */
export function applySourceSync(input = {}) {
  let stagingDir = ''
  let incoming = ''
  let installedDir = ''
  let backup = null
  let swapped = false
  let movedOld = false
  try {
    const opts = normalizeArgs(input)
    const home = normalizeHome(opts.home)
    const selected = selectSource(home, opts, { requireEnabled: true })
    if (!selected.ok) return selected
    const { source, id } = selected
    stagingDir = stagingDirFor(home, id)
    if (!isDirectory(stagingDir) || !fs.existsSync(path.join(stagingDir, '.git'))) {
      return fail('STAGING_MISSING', `no staged clone for source "${id}"; run plan first`, { id })
    }
    const git = checkGit(opts)
    if (!git.ok) return { ...git, id }
    const head = runGit(['-C', stagingDir, 'rev-parse', 'HEAD'], { opts, timeoutMs: 20000 })
    if (!head.ok || !looksLikeCommit(head.stdout.trim().toLowerCase())) {
      return fail('GIT_FAILED', `cannot read staged commit: ${head.error ?? 'unexpected output'}`, { id })
    }
    const commit = head.stdout.trim().toLowerCase()
    const confirm = typeof opts.confirmCommit === 'string' ? opts.confirmCommit.trim().toLowerCase() : ''
    if (!confirm) {
      return fail('CONFIRM_REQUIRED', 'apply requires confirmCommit equal to the planned full commit', { id, commit })
    }
    if (confirm !== commit) {
      return fail('CONFIRM_MISMATCH', `confirmCommit ${confirm} does not match staged commit ${commit}`, { id, commit, confirmCommit: confirm })
    }
    const component = resolveComponentDir(stagingDir, selected.subdir)
    if (!component.ok) return { ...component, id, commit }
    const inspected = inspectComponentSkills(component.dir)
    if (!inspected.ok) return { ...inspected, id, commit }
    const skills = inspected.skills
    if (skills.length === 0) return fail('NO_SKILLS', 'source component contains no skill directories with SKILL.md', { id, commit })
    // 1) 任何 block 技能默认且始终拒绝，旧版本保持不动
    const blocked = skills.filter(s => s.verdict === 'block').map(s => ({ ...skillBrief(s), findings: s.findings }))
    if (blocked.length > 0) {
      return fail('BLOCKED_SKILLS', `${blocked.length} skill(s) blocked by static scan: ${blocked.map(s => s.name).join(', ')}`, {
        id, commit, blocked, blockedSkills: blocked.map(s => s.name),
      })
    }
    // 2) 清单与签名策略
    const manifestEval = evaluateComponentManifest({ componentDir: component.dir, repoRoot: component.repoRoot, skills, source, id, subdir: selected.subdir })
    if (!manifestEval.ok) {
      return fail(manifestEval.code, manifestEval.error, { id, commit, manifest: manifestEval.manifest, signature: manifestEval.signature, issues: manifestEval.issues })
    }
    const manifest = manifestEval.manifest ?? null
    const signature = manifestEval.signature ?? null

    // 3) 读取旧状态并计算与旧安装的 diff（在切换前）
    const stateFileOpt = typeof opts.statePath === 'string' && opts.statePath.trim() ? opts.statePath.trim() : undefined
    const stateInfo = readStateDoc(home, stateFileOpt)
    if (stateInfo.corrupted) {
      return fail('STATE_CORRUPTED', 'sources-state.json is corrupted; refusing to overwrite it (would lose other sources and rollback pointers). Back it up and repair/remove it manually, then retry', { id })
    }
    const stateDoc = stateInfo.doc
    const oldState = stateDoc.sources[id] ?? null
    installedDir = managedSourceDir(home, id)
    let previousSkills = Array.isArray(oldState?.skills) ? oldState.skills : []
    if (!oldState && isDirectory(installedDir)) {
      const inst = inspectComponentSkills(installedDir)
      previousSkills = inst.ok ? inst.skills : []
    }
    const diff = buildDiff(previousSkills, oldState?.commit ?? null, skills, commit)
    const previousCommit = oldState?.commit ?? null
    const now = new Date().toISOString()
    const sourcesRoot = managedSourcesRoot(home)
    if (!isInside(sourcesRoot, path.join(sourcesRoot, id))) return fail('UNSAFE_PATH', 'installed path escapes sources root', { id })

    // 4) 构建 incoming（与 installed 同卷、同父目录，保证 rename 原子）
    try { fs.mkdirSync(sourcesRoot, { recursive: true }) } catch (error) {
      return fail('INSTALL_FAILED', `cannot create sources root: ${String(error?.message ?? error)}`, { id })
    }
    incoming = path.join(sourcesRoot, `.incoming-${id}-${randomToken()}`)
    let copiedFiles = 0
    let skippedSymlinks = 0
    try {
      fs.mkdirSync(incoming, { recursive: true })
      for (const skill of skills) {
        const res = copySkillDir(path.join(component.dir, skill.dirName), path.join(incoming, skill.dirName))
        copiedFiles += res.copiedFiles
        skippedSymlinks += res.skippedSymlinks
      }
    } catch (error) {
      try { fs.rmSync(incoming, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* ignore */ }
      return fail('COPY_FAILED', `failed to build install tree: ${String(error?.message ?? error)}`, { id })
    }

    // 5) 备份旧安装并切换
    const backupsRoot = backupsRootFor(home, id)
    if (fs.existsSync(installedDir)) {
      let backupId = `${compactTimestamp()}-${(previousCommit ?? 'unknown').slice(0, 8)}`
      let backupDir = path.join(backupsRoot, backupId)
      let n = 2
      while (fs.existsSync(backupDir)) { backupId = `${compactTimestamp()}-${(previousCommit ?? 'unknown').slice(0, 8)}-${n++}`; backupDir = path.join(backupsRoot, backupId) }
      try {
        fs.mkdirSync(backupDir, { recursive: true })
        const bSkills = path.join(backupDir, 'skills')
        fs.renameSync(installedDir, bSkills)
        movedOld = true
        backup = {
          id: backupId, dir: backupDir, skillsDir: bSkills,
          commit: previousCommit, createdAt: now,
        }
        // 旧状态快照；目录存在但无旧状态时合成最小快照，保证 rollback 能恢复状态与技能清单
        const backupState = oldState ?? {
          schemaVersion: STATE_SCHEMA_VERSION, id,
          repo: selected.repo, ref: selected.ref, subdir: selected.subdir, trust: source.trust,
          commit: null, installedDir, installedAt: now, updatedAt: now,
          skills: (previousSkills ?? []).map(skillStateView),
          manifest: null, manifestDigest: null,
          signature: { required: false, present: false, verified: false, status: 'absent', algorithm: null },
          backup: null,
        }
        fs.writeFileSync(path.join(backupDir, 'state.json'), JSON.stringify(backupState, null, 2) + '\n', 'utf8')
      } catch (error) {
        if (movedOld && fs.existsSync(backup?.skillsDir) && !fs.existsSync(installedDir)) {
          try { fs.renameSync(backup.skillsDir, installedDir) } catch { /* best effort */ }
        }
        try { fs.rmSync(incoming, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* ignore */ }
        return fail('BACKUP_FAILED', `failed to back up existing install: ${String(error?.message ?? error)}`, { id })
      }
    }
    try {
      fs.renameSync(incoming, installedDir)
      swapped = true
    } catch (error) {
      if (movedOld && backup?.skillsDir && fs.existsSync(backup.skillsDir) && !fs.existsSync(installedDir)) {
        try { fs.renameSync(backup.skillsDir, installedDir) } catch { /* ignore */ }
      }
      try { fs.rmSync(incoming, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch { /* ignore */ }
      return fail('SWAP_FAILED', `atomic swap failed, previous install preserved: ${String(error?.message ?? error)}`, { id, rolledBack: true })
    }

    // 6) 写状态（全局 sources-state.json 按 id 分槽；原子写）
    const scanSummary = {
      total: skills.length,
      allow: skills.filter(s => s.verdict === 'allow').length,
      warn: skills.filter(s => s.verdict === 'warn').length,
      block: 0,
    }
    const newState = {
      schemaVersion: STATE_SCHEMA_VERSION,
      id,
      repo: selected.repo,
      ref: selected.ref,
      subdir: selected.subdir,
      trust: source.trust,
      commit,
      previousCommit,
      installedDir,
      installedAt: now,
      updatedAt: now,
      skills: skills.map(skillStateView),
      manifest: manifest ?? {
        present: false, path: null, digest: null, digestVerified: false,
        skillsMatch: false, signed: false, signatureAlgorithm: null,
      },
      manifestDigest: manifest?.digest ?? null,
      signature,
      scan: scanSummary,
      backup: backup ? { id: backup.id, dir: backup.dir, commit: backup.commit, createdAt: backup.createdAt } : null,
      appliedAt: now,
    }
    const nextDoc = {
      schemaVersion: STATE_SCHEMA_VERSION,
      updatedAt: now,
      sources: { ...stateDoc.sources, [id]: newState },
    }
    const stateFile = stateInfo.file
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true })
      atomicWriteJson(stateFile, nextDoc)
    } catch (error) {
      // 状态写入失败：回滚安装切换（并保留旧状态文件原样）
      try {
        if (swapped && fs.existsSync(installedDir)) fs.rmSync(installedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        if (movedOld && backup?.skillsDir && fs.existsSync(backup.skillsDir)) fs.renameSync(backup.skillsDir, installedDir)
      } catch { /* best effort */ }
      return fail('STATE_WRITE_FAILED', `failed to write state; previous install restored: ${String(error?.message ?? error)}`, { id, rolledBack: true })
    }
    const stats = {
      scanned: skills.length,
      skills: skills.length,
      added: diff.counts.added,
      removed: diff.counts.removed,
      changed: diff.counts.changed,
      unchanged: diff.counts.unchanged,
      allow: scanSummary.allow,
      warn: scanSummary.warn,
      block: 0,
      filesCopied: copiedFiles,
      skippedSymlinks,
    }
    return {
      ok: true,
      id, repo: selected.repo, ref: selected.ref, subdir: selected.subdir, trust: source.trust,
      commit, previousCommit,
      installedDir, backup: backup ? { id: backup.id, dir: backup.dir, commit: backup.commit, createdAt: backup.createdAt } : null,
      skills: skills.map(skillBrief), diff, manifest, signature, state: newState, stats,
      warnings: inspected.warnings ?? [],
    }
  } catch (error) {
    // 兜底回滚
    try {
      if (swapped && installedDir && fs.existsSync(installedDir)) fs.rmSync(installedDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      if (movedOld && backup?.skillsDir && fs.existsSync(backup.skillsDir) && installedDir) fs.renameSync(backup.skillsDir, installedDir)
      if (incoming && fs.existsSync(incoming)) fs.rmSync(incoming, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch { /* ignore */ }
    return fail('INTERNAL', String(error?.message ?? error))
  }
}

// ── rollbackSource ────────────────────────────────────────────────────────────

/**
 * 切回上一备份并恢复当时的 sources-state.json 条目。
 * 可连续调用（恢复到更早备份），无备份返回 {ok:false, code:'NO_BACKUP'}。
 */
export function rollbackSource(input = {}) {
  let installedDir = ''
  let backupSkillsDir = ''
  let displacedDir = null
  let restoredSwapped = false
  try {
    const opts = normalizeArgs(input)
    const home = normalizeHome(opts.home)
    const id = typeof opts.id === 'string' ? opts.id.trim() : ''
    if (!id) return fail('ID_REQUIRED', 'rollbackSource requires id')
    if (!isValidRemoteId(id)) return fail('INVALID_ID', `invalid source id: ${String(id)}`)
    const stateFileOpt = typeof opts.statePath === 'string' && opts.statePath.trim() ? opts.statePath.trim() : undefined
    const stateInfo = readStateDoc(home, stateFileOpt)
    if (stateInfo.corrupted) {
      return fail('STATE_CORRUPTED', 'sources-state.json is corrupted; refusing rollback that would overwrite/repair state automatically', { id })
    }
    const stateDoc = stateInfo.doc
    const current = stateDoc.sources[id] ?? null
    if (!current) return fail('NOT_INSTALLED', `no installed state recorded for source: ${id}`, { id })
    const backup = current.backup
    const backupsRoot = backupsRootFor(home, id)
    if (!isPlainObject(backup) || typeof backup.dir !== 'string' || !backup.dir) {
      return fail('NO_BACKUP', `no previous backup available for source: ${id}`, { id })
    }
    const backupDir = path.resolve(backup.dir)
    if (!isInside(backupsRoot, backupDir)) return fail('INVALID_BACKUP', 'recorded backup path escapes backups directory', { id })
    backupSkillsDir = path.join(backupDir, 'skills')
    if (!isDirectory(backupSkillsDir)) return fail('NO_BACKUP', `previous backup directory is missing for source: ${id}`, { id })
    installedDir = managedSourceDir(home, id)
    if (!installedDir) return fail('INVALID_ID', 'cannot resolve managed install dir', { id })
    const now = new Date().toISOString()
    const previousState = readBackupState(backupDir)
    const backupCommit = previousState?.commit ?? backup.commit ?? null

    // 当前安装移走（保留在 backups/<id>/.replaced-* 便于取证/回退）
    if (fs.existsSync(installedDir)) {
      fs.mkdirSync(backupsRoot, { recursive: true })
      displacedDir = path.join(backupsRoot, `.replaced-${compactTimestamp()}-${randomToken()}`)
      fs.renameSync(installedDir, displacedDir)
    }
    fs.mkdirSync(path.dirname(installedDir), { recursive: true })
    try {
      fs.renameSync(backupSkillsDir, installedDir)
      restoredSwapped = true
    } catch (error) {
      if (displacedDir && fs.existsSync(displacedDir) && !fs.existsSync(installedDir)) {
        try { fs.renameSync(displacedDir, installedDir) } catch { /* ignore */ }
      }
      return fail('ROLLBACK_FAILED', `failed to restore backup: ${String(error?.message ?? error)}`, { id })
    }
    let restored
    if (isPlainObject(previousState)) {
      restored = {
        ...previousState,
        id,
        schemaVersion: previousState.schemaVersion ?? STATE_SCHEMA_VERSION,
        restoredAt: now,
        restoredFromCommit: current.commit ?? null,
        updatedAt: now,
        installedDir,
      }
    } else {
      restored = {
        schemaVersion: STATE_SCHEMA_VERSION, id,
        repo: current.repo ?? null, ref: current.ref ?? null, subdir: current.subdir ?? '',
        trust: current.trust ?? 'unknown',
        commit: backupCommit,
        installedDir,
        installedAt: now, updatedAt: now, restoredAt: now,
        restoredFromCommit: current.commit ?? null,
        skills: [],
        manifest: null, manifestDigest: null, signature: null,
        backup: null,
      }
    }
    const nextDoc = {
      schemaVersion: STATE_SCHEMA_VERSION,
      updatedAt: now,
      sources: { ...stateDoc.sources, [id]: restored },
    }
    try {
      atomicWriteJson(stateInfo.file, nextDoc)
    } catch (error) {
      // 恢复状态写失败：把旧备份放回去、当前安装复位
      try {
        if (restoredSwapped && fs.existsSync(installedDir)) fs.renameSync(installedDir, backupSkillsDir)
        if (displacedDir && fs.existsSync(displacedDir) && !fs.existsSync(installedDir)) fs.renameSync(displacedDir, installedDir)
      } catch { /* ignore */ }
      return fail('STATE_WRITE_FAILED', `failed to write restored state: ${String(error?.message ?? error)}`, { id, rolledBack: true })
    }
    return {
      ok: true,
      id,
      restoredCommit: restored.commit ?? null,
      fromCommit: current.commit ?? null,
      installedDir,
      restoredState: restored,
      replacedBackupDir: displacedDir,
    }
  } catch (error) {
    try {
      if (restoredSwapped && installedDir && fs.existsSync(installedDir) && backupSkillsDir && !fs.existsSync(backupSkillsDir)) fs.renameSync(installedDir, backupSkillsDir)
      if (displacedDir && fs.existsSync(displacedDir) && installedDir && !fs.existsSync(installedDir)) fs.renameSync(displacedDir, installedDir)
    } catch { /* ignore */ }
    return fail('INTERNAL', String(error?.message ?? error))
  }
}

// ── 宿主运行时技能目录接入（ctx.skills）───────────────────────────────────────

function stripFrontmatter(text) {
  const m = /^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/.exec(String(text ?? ''))
  return m ? String(text).slice(m[0].length) : String(text ?? '')
}

/**
 * 读取宿主 ctx.skills 的运行时目录（实证见 docs/superpowers/specs/2026-12-14-source-sync-design.md）：
 *   - snapshot({cwd, signal}) → { skills: SkillSummary[], complete }
 *   - get(name, {cwd, signal}) → SkillDefinition | undefined（含 content 正文与 path）
 * 返回 {ok, complete, skills:[{name, description, desc, whenToUse?, path, content, source, provider, invocation, resourceBase?}], count}。
 * 缺服务/调用失败不抛异常，返回 {ok:false, code:'SKILLS_UNAVAILABLE', ...}。
 */
export async function collectRuntimeSkills(skillsService, opts = {}) {
  if (!skillsService || typeof skillsService.snapshot !== 'function') {
    return { ok: false, code: 'SKILLS_UNAVAILABLE', error: 'ctx.skills.snapshot is not available', skills: [], count: 0, complete: false }
  }
  const lookup = {}
  if (typeof opts.cwd === 'string' && opts.cwd.trim()) lookup.cwd = opts.cwd
  if (opts.scope !== undefined) lookup.scope = opts.scope
  if (opts.signal !== undefined) lookup.signal = opts.signal
  let snap
  try {
    snap = await skillsService.snapshot(lookup)
  } catch (error) {
    return { ok: false, code: 'SKILLS_UNAVAILABLE', error: `ctx.skills.snapshot failed: ${String(error?.message ?? error)}`, skills: [], count: 0, complete: false }
  }
  const summaries = Array.isArray(snap) ? snap : (Array.isArray(snap?.skills) ? snap.skills : [])
  const complete = Array.isArray(snap) ? true : snap?.complete !== false
  const includeContent = opts.includeContent !== false
  const skills = []
  for (const summary of summaries) {
    if (!summary || typeof summary.name !== 'string') continue
    let def = null
    let contentError = null
    if (includeContent && typeof skillsService.get === 'function') {
      try { def = await skillsService.get(summary.name, lookup) } catch (error) { contentError = String(error?.message ?? error) }
    }
    const merged = def && typeof def === 'object' ? { ...summary, ...def } : summary
    const entry = {
      name: merged.name,
      desc: typeof merged.description === 'string' ? merged.description : '',
      description: typeof merged.description === 'string' ? merged.description : '',
      ...(typeof merged.whenToUse === 'string' ? { whenToUse: merged.whenToUse } : {}),
      path: typeof merged.path === 'string' ? merged.path : null,
      content: typeof merged.content === 'string' ? merged.content : null,
      source: merged.source ?? null,
      provider: merged.provider ?? null,
      invocation: isPlainObject(merged.invocation) ? { ...merged.invocation } : null,
      ...(merged.resourceBase ? { resourceBase: merged.resourceBase } : {}),
      ...(contentError ? { contentError } : {}),
    }
    skills.push(entry)
  }
  return { ok: true, complete, count: skills.length, skills }
}

/**
 * 可选的 ctx.skills provider：把已安装的托管远程来源根暴露给宿主模型技能目录
 * （不经索引/归档，直接按 DSH SkillProvider 契约提供 list/get）。
 * 使用：ctx.skills.registerProvider((control) => createManagedSkillsProvider({home, configPath, control}))
 * 或在 apply 时保存返回的 provider 并在 sync apply/rollback 后调用 provider.invalidate?.()。
 */
export function createManagedSkillsProvider(opts = {}) {
  const home = normalizeHome(opts.home)
  const configPath = typeof opts.configPath === 'string' && opts.configPath.trim() ? opts.configPath.trim() : undefined
  const providerName = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : 'skill-router-sources'
  const rank = Number.isFinite(opts.rank) ? opts.rank : 350
  const sourceLabel = 'skill-router-sources'
  const control = opts.control
  const managedRoots = () => {
    try {
      const configOpts = { home, ...(configPath ? { configPath } : {}) }
      return resolveUserRoots(home, configOpts).filter(r => r.kind === 'managed')
    } catch { return [] }
  }
  const provider = {
    name: providerName,
    async list(lookup = {}) {
      if (lookup?.signal?.aborted) return []
      const roots = managedRoots()
      if (!roots.length) return []
      let scanned = []
      try { scanned = scanSkills(roots) } catch { scanned = [] }
      const out = []
      const seen = new Set()
      for (const s of scanned) {
        if (!s || s.invalid || !s.file) continue
        if (seen.has(s.name)) continue
        const dir = path.dirname(s.file)
        let scan
        try { scan = scanSkillDir(dir, s.name) } catch { scan = null }
        if (!scan || scan.verdict === 'block') continue
        seen.add(s.name)
        out.push({
          name: s.name,
          description: s.desc || s.name,
          invocation: { modelInvocable: !s.archived, userInvocable: true },
          source: sourceLabel,
          provider: providerName,
          rank,
          locator: { file: s.file, dir },
          path: s.file,
        })
      }
      return out
    },
    async get(candidate = {}) {
      const loc = candidate?.locator
      const file = typeof loc?.file === 'string' ? loc.file : (typeof candidate?.path === 'string' ? candidate.path : '')
      if (!file) return undefined
      const dir = path.dirname(file)
      // 仅允许读取当前托管根下的真实文件
      const roots = managedRoots().map(r => { try { return fs.realpathSync(r.dir) } catch { return path.resolve(r.dir) } })
      let realFile
      try { realFile = fs.realpathSync(file) } catch { return undefined }
      if (!roots.some(root => isInside(root, realFile))) return undefined
      let text
      try { text = fs.readFileSync(realFile, 'utf8') } catch { return undefined }
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      const fm = parseSkillFrontmatter(text)
      if (!fm.ok || fm.name !== candidate.name) return undefined
      let scan
      try { scan = scanSkillDir(dir, fm.name) } catch { scan = null }
      if (!scan || scan.verdict === 'block') return undefined
      const sourceRoot = roots.find(root => isInside(root, realFile))
      const relDir = sourceRoot ? path.dirname(path.relative(sourceRoot, realFile)) : ''
      return {
        name: fm.name,
        description: fm.description,
        invocation: { modelInvocable: !fm.disabled, userInvocable: true },
        source: sourceLabel,
        provider: providerName,
        content: stripFrontmatter(text),
        path: realFile,
        resourceBase: { kind: 'directory', path: dir },
        ...(relDir ? { metadata: { managedRoot: path.basename(sourceRoot), dir: relDir.replace(/\\/g, '/') } } : {}),
      }
    },
    invalidate() {
      try { control?.invalidate?.() } catch { /* ignore */ }
    },
  }
  return provider
}

/** 便捷注册：skillsService.registerProvider(control => createManagedSkillsProvider({...}))，返回 disposer。 */
export function registerManagedSkillsProvider(skillsService, opts = {}) {
  if (!skillsService || typeof skillsService.registerProvider !== 'function') {
    throw new TypeError('registerManagedSkillsProvider requires ctx.skills.registerProvider')
  }
  let provider = null
  const dispose = skillsService.registerProvider((control) => {
    provider = createManagedSkillsProvider({ ...opts, control })
    return provider
  })
  return {
    dispose,
    invalidate: () => { try { provider?.invalidate?.() } catch { /* ignore */ } },
  }
}
