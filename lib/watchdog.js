// Watchdog：磁盘技能根 vs 索引的漂移检测 + fs.watch 防抖 + 周期巡检 + 自动重建自愈
//
// 设计要点：
//   - 全部同步 API（与 store.js / indexer.js 的同步链路一致）：start/stop/checkNow/snapshot 均返回普通对象。
//     rebuild 回调必须是同步函数（默认调用 indexer.buildIndex）；返回 Promise 会按重建失败处理并记录原因。
//   - 漂移检测不依赖索引生成时间：按技能路径比对 name/desc/archived；索引条目带 sha256 时按内容哈希比对；
//     带 size/mtimeMs 时按 stat 比对；老格式索引（无上述字段）退回比对 headings/excerpt。
//   - 重建前把当前有效索引备份为 `<indexPath>.last-good`；重建失败且当前索引缺失/损坏时自动回填 last-good。
//   - checkNow 在 `<indexPath>.lock` 文件锁内完成「读索引 → 扫盘 → 必要时重建」，与其它进程/工具写入互斥。
//   - 定时器全部 unref 且 stop() 清理；fs.watch 以 persistent:false 创建并在 stop() 全部 close。
//     fs.watch 回调 / 定时器回调内不抛未捕获异常，所有失败只记录日志与快照。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteFile, withFileLock, sha256Text } from './store.js'
import { buildIndex } from './indexer.js'
import { fingerprintSkillDir } from './fingerprint.js'

export const LAST_GOOD_SUFFIX = '.last-good'
export const WATCHDOG_LOCK_SUFFIX = '.lock'
export const DEFAULT_CHECK_INTERVAL_MS = 30000
export const DEFAULT_DEBOUNCE_MS = 500

function currentHome() {
  return process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
}

function pathKey(file) {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

// ── frontmatter / 抽取（与 indexer 的规则保持一致；仅用于磁盘侧比对，不写索引） ──────────────

function readDescription(fm) {
  const lines = fm.split(/\r?\n/)
  const i = lines.findIndex(l => /^description:\s*/.test(l))
  if (i === -1) return ''
  const head = lines[i].replace(/^description:\s*/, '')
  if (/^[|>]/.test(head)) {
    const block = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (/^\s+\S/.test(line) || line.trim() === '') block.push(line.trim())
      else break
    }
    return block.join(' ').replace(/\s+/g, ' ').trim()
  }
  return head.replace(/\s+/g, ' ').trim()
}

function parseDiskSkill(text) {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return { ok: false, error: 'missing frontmatter' }
  const fm = m[1]
  const name = (/^name:\s*(.+)$/m.exec(fm)?.[1] ?? '').trim().replace(/^["']|["']$/g, '')
  if (!name) return { ok: false, error: 'missing name' }
  const description = readDescription(fm)
  if (!description) return { ok: false, error: 'missing description' }
  const disabled = /^disable-model-invocation:\s*true\s*$/m.test(fm)
  return { ok: true, name, description, disabled }
}

function extractHeadings(text) {
  const out = []
  let inFence = false
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue }
    if (inFence) continue
    const m = /^#{2,4}\s+(.+?)\s*$/.exec(raw)
    if (!m) continue
    const h = m[1].replace(/[`*_~]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim()
    if (h && h.length <= 120) out.push(h)
    if (out.length >= 32) break
  }
  return [...new Set(out)]
}

function extractExcerpt(text, maxChars = 1600) {
  let body = String(text ?? '').replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '')
  body = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:>|[-*+]|\d+\.)\s+/gm, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, ' ')
    .replace(/[*_~|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return body.slice(0, maxChars)
}

// ── 磁盘扫描与索引校验 ────────────────────────────────────────────────────────

function normalizeRoots(input, home) {
  let raw = typeof input === 'function' ? input() : input
  if (raw === undefined || raw === null) {
    raw = [
      { id: 'user-dsh', dir: path.join(home, '.dsh', 'skills') },
      { id: 'user-agents', dir: path.join(home, '.agents', 'skills') },
    ]
  }
  if (!Array.isArray(raw)) raw = [raw]
  const out = []
  const seen = new Set()
  raw.forEach((r, index) => {
    if (!r) return
    const isString = typeof r === 'string'
    const dirRaw = isString ? r : (r.dir ?? r.path ?? r.root)
    if (typeof dirRaw !== 'string' || !dirRaw.trim()) return
    const dir = path.resolve(dirRaw)
    const key = pathKey(dir)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ id: !isString && r.id ? String(r.id) : `root-${index}`, dir })
  })
  return out
}

function scanDiskRoots(roots) {
  const skills = new Map()
  let scanned = 0
  for (const root of roots) {
    let entries
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const file = path.join(root.dir, e.name, 'SKILL.md')
      let text
      let stat
      try {
        stat = fs.statSync(file)
        if (!stat.isFile()) continue
        text = fs.readFileSync(file, 'utf8')
      } catch { continue }
      const fm = parseDiskSkill(text)
      if (!fm.ok) continue // 与 buildIndex 一致：无效技能不进索引，不构成漂移
      const dirFp = fingerprintSkillDir(path.dirname(file))
      const key = pathKey(file)
      if (skills.has(key)) continue // 同文件被重复配置到多个根时只算一次
      skills.set(key, {
        key, name: fm.name, desc: fm.description, archived: fm.disabled,
        path: file, root: root.id,
        sha256: sha256Text(text), size: stat.size, mtimeMs: stat.mtimeMs,
        dirSha256: dirFp.dirSha256,
        headings: extractHeadings(text), excerpt: extractExcerpt(text),
      })
      scanned++
    }
  }
  const byName = new Map()
  for (const skill of skills.values()) {
    if (!byName.has(skill.name)) byName.set(skill.name, [])
    byName.get(skill.name).push(skill)
  }
  return { skills, byName, scanned, roots: roots.map(r => r.id) }
}

function validateIndexDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.groups)) {
    return { ok: false, error: 'missing groups array' }
  }
  for (const g of doc.groups) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.skills)) return { ok: false, error: 'malformed group' }
    for (const s of g.skills) {
      if (!s || typeof s !== 'object' || typeof s.name !== 'string') return { ok: false, error: 'malformed skill entry' }
    }
  }
  return { ok: true }
}

function readIndexState(indexPath) {
  let raw
  try {
    raw = fs.readFileSync(indexPath, 'utf8')
  } catch (error) {
    return { exists: false, raw: null, doc: null, valid: false, error: error?.code === 'ENOENT' ? 'missing' : String(error?.message ?? error) }
  }
  if (!raw.trim()) return { exists: true, raw, doc: null, valid: false, error: 'empty file' }
  let doc
  try { doc = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) }
  catch (error) { return { exists: true, raw, doc: null, valid: false, error: `invalid JSON: ${String(error?.message ?? error)}` } }
  const v = validateIndexDoc(doc)
  if (!v.ok) return { exists: true, raw, doc: null, valid: false, error: `invalid index shape: ${v.error}` }
  return { exists: true, raw, doc, valid: true, error: null }
}

function flattenEntries(doc) {
  const out = []
  for (const g of doc?.groups ?? []) {
    for (const s of g?.skills ?? []) out.push(s)
  }
  return out
}

function computeDrift(indexState, disk) {
  if (!indexState.exists) {
    const wanted = [...disk.skills.values()].filter(s => s.archived)
    return {
      drifted: true, indexMissing: true, indexInvalid: false, reasons: ['index-missing'],
      added: wanted.map(s => ({ name: s.name, path: s.path, archived: s.archived })),
      removed: [], changed: [], indexError: null,
      counts: { disk: disk.scanned, indexed: 0, archivedOnDisk: [...disk.skills.values()].filter(s => s.archived).length },
    }
  }
  if (!indexState.valid) {
    return {
      drifted: true, indexMissing: false, indexInvalid: true, reasons: ['index-invalid'],
      added: [], removed: [], changed: [], indexError: indexState.error ?? 'invalid index',
      counts: { disk: disk.scanned, indexed: 0, archivedOnDisk: [...disk.skills.values()].filter(s => s.archived).length },
    }
  }
  const entries = flattenEntries(indexState.doc)
  const includeAll = entries.some(e => e.archived === false) || /all local skills/i.test(String(indexState.doc.note ?? ''))
  const added = []
  const removed = []
  const changed = []
  const matchedDiskKeys = new Set()

  for (const entry of entries) {
    let skill = null
    if (typeof entry.path === 'string' && entry.path) {
      skill = disk.skills.get(pathKey(entry.path)) ?? null
    } else {
      const candidates = disk.byName.get(entry.name) ?? []
      skill = candidates.find(c => !matchedDiskKeys.has(c.key)) ?? null
    }
    if (!skill) {
      removed.push({ name: entry.name, path: entry.path ?? null, why: 'missing-or-invalid-on-disk' })
      continue
    }
    matchedDiskKeys.add(skill.key)
    const fields = []
    if (entry.name !== skill.name) fields.push('name')
    if ((entry.desc ?? '') !== skill.desc) fields.push('desc')
    if (Boolean(entry.archived) !== Boolean(skill.archived)) fields.push('archived')
    const hasHash = typeof entry.sha256 === 'string' && entry.sha256.length > 0
    if (hasHash) {
      if (entry.sha256 !== skill.sha256) fields.push('sha256')
      // 0.4.0 目录指纹：条目有 sha256 但没有 dirSha256 视为旧 schema，触发重建升级；有则比较整个目录。
      if (typeof entry.dirSha256 === 'string' && entry.dirSha256.length > 0) {
        if (entry.dirSha256 !== skill.dirSha256) fields.push('dirSha256')
      } else {
        fields.push('missing-dirSha256')
      }
    } else {
      if (Number.isFinite(entry.size) && entry.size !== skill.size) fields.push('size')
      if (Number.isFinite(entry.mtimeMs) && Math.abs(entry.mtimeMs - skill.mtimeMs) > 1.5) fields.push('mtimeMs')
      if (Array.isArray(entry.headings) && JSON.stringify(entry.headings) !== JSON.stringify(skill.headings)) fields.push('headings')
      if (typeof entry.excerpt === 'string' && entry.excerpt !== skill.excerpt) fields.push('excerpt')
    }
    if (fields.length) changed.push({ name: entry.name, path: entry.path ?? skill.path, fields })
  }

  for (const skill of disk.skills.values()) {
    if (matchedDiskKeys.has(skill.key)) continue
    if (skill.archived || includeAll) added.push({ name: skill.name, path: skill.path, archived: skill.archived })
  }

  const reasons = []
  if (added.length) reasons.push('added')
  if (removed.length) reasons.push('removed')
  if (changed.length) reasons.push('changed')
  return {
    drifted: reasons.length > 0,
    indexMissing: false, indexInvalid: false,
    reasons, added, removed, changed, indexError: null,
    counts: { disk: disk.scanned, indexed: entries.length, archivedOnDisk: [...disk.skills.values()].filter(s => s.archived).length, includeAll },
  }
}

function readLastGood(lastGoodPath) {
  let raw
  try { raw = fs.readFileSync(lastGoodPath, 'utf8') } catch (error) {
    return { exists: false, valid: false, raw: null, error: error?.code === 'ENOENT' ? 'missing' : String(error?.message ?? error) }
  }
  let doc
  try { doc = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) } catch (error) {
    return { exists: true, valid: false, raw, error: `invalid JSON: ${String(error?.message ?? error)}` }
  }
  const v = validateIndexDoc(doc)
  return { exists: true, valid: v.ok, raw, error: v.ok ? null : v.error }
}

function clone(value) {
  if (value === undefined || value === null) return value
  try { return structuredClone(value) } catch { return JSON.parse(JSON.stringify(value)) }
}

function summarizeRebuild(r) {
  if (!r || typeof r !== 'object') return null
  const out = {}
  for (const key of ['total', 'indexed', 'invalid', 'attributed', 'withSearchText', 'outJson', 'outMd']) {
    if (r[key] !== undefined) out[key] = r[key]
  }
  return Object.keys(out).length ? out : null
}

/**
 * 创建 watchdog 实例。
 * @param {object} [options]
 * @param {Array<{id:string,dir:string}|string>|Function} [options.roots] 技能根；可传函数动态返回
 * @param {string} [options.indexPath] 默认 <home>/.dsh/skills-INDEX.json
 * @param {string} [options.mdPath] 默认 <home>/.dsh/skills-INDEX.md
 * @param {string} [options.lastGoodPath] 默认 `<indexPath>.last-good`
 * @param {string} [options.lockPath] 默认 `<indexPath>.lock`
 * @param {Function} [options.rebuild] 同步重建回调 (ctx) => stats|void；默认 buildIndex({roots,outJson,outMd,home})
 * @param {boolean} [options.onlyArchived] 仅默认 rebuild 使用；缺省沿用 buildIndex 默认（true）
 * @param {object|Function} [options.buildOptions] 仅默认 rebuild 使用：合并进 buildIndex 的额外选项
 *   （如 {excludeNames, attributionOverrides} 或返回这些选项的函数）
 * @param {string} [options.home] 默认 DSH_SKILL_ROUTER_HOME 或 os.homedir()
 * @param {number} [options.checkIntervalMs] 周期巡检间隔，默认 30000；0/false/null 关闭周期巡检
 * @param {number} [options.debounceMs] fs.watch 事件防抖，默认 500
 * @param {number} [options.debounceMaxWaitMs] 持续事件下的最长等待，默认 max(debounceMs*4, 250)
 * @param {boolean} [options.watch] false 时不创建任何 fs.watch（测试/受限环境）
 * @param {boolean} [options.autoRebuild] 默认 true；false 时只检测不重建
 * @param {number} [options.lockTimeoutMs] 默认 8000
 * @param {number} [options.lockStaleMs] 默认 60000
 * @param {{info?:Function,warn?:Function,debug?:Function}|Console} [options.logger]
 */
export function createWatchdog(options = {}) {
  const home = path.resolve(options.home ?? currentHome())
  const indexPath = path.resolve(options.indexPath ?? path.join(home, '.dsh', 'skills-INDEX.json'))
  const mdPath = path.resolve(options.mdPath ?? path.join(home, '.dsh', 'skills-INDEX.md'))
  const lastGoodPath = path.resolve(options.lastGoodPath ?? `${indexPath}${LAST_GOOD_SUFFIX}`)
  const lockPath = path.resolve(options.lockPath ?? `${indexPath}${WATCHDOG_LOCK_SUFFIX}`)
  const rootsOption = options.roots
  const onlyArchived = options.onlyArchived
  const checkIntervalMs = normalizeInterval(options.checkIntervalMs, DEFAULT_CHECK_INTERVAL_MS)
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : DEFAULT_DEBOUNCE_MS
  const debounceMaxWaitMs = Number.isFinite(options.debounceMaxWaitMs) && options.debounceMaxWaitMs >= 0
    ? options.debounceMaxWaitMs : Math.max(debounceMs * 4, 250)
  const useWatch = options.watch !== false && options.watch !== 0
  const autoRebuild = options.autoRebuild !== false
  const lockTimeoutMs = Number.isFinite(options.lockTimeoutMs) ? Math.max(0, options.lockTimeoutMs) : 8000
  const lockStaleMs = Number.isFinite(options.lockStaleMs) ? options.lockStaleMs : 60000
  const logger = options.logger ?? null
  const rebuild = typeof options.rebuild === 'function' ? options.rebuild : defaultRebuild
  const buildOptions = options.buildOptions

  function log(level, message) {
    try { logger?.[level]?.(message) } catch { /* 日志失败不影响 watchdog */ }
  }

  function resolveRoots() {
    return normalizeRoots(rootsOption, home)
  }

  function defaultRebuild(ctx) {
    // 先让 buildIndex 写到同目录临时文件，再用原子 rename 替换正式 JSON/MD：
    // 读取方（loadIndex 等）不会在重建过程中看到半截索引。
    const nonce = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const tmpJson = `${indexPath}.tmp-${nonce}.json`
    const tmpMd = `${mdPath}.tmp-${nonce}.md`
    try {
      const extra = typeof buildOptions === 'function' ? buildOptions(ctx) : buildOptions
      const args = { ...(extra && typeof extra === 'object' ? extra : {}), roots: ctx.roots, outJson: tmpJson, outMd: tmpMd, home }
      if (onlyArchived !== undefined) args.onlyArchived = onlyArchived
      const stats = buildIndex(args)
      const mdRaw = fs.readFileSync(tmpMd)
      const jsonRaw = fs.readFileSync(tmpJson)
      atomicWriteFile(mdPath, mdRaw)
      atomicWriteFile(indexPath, jsonRaw)
      return { ...(stats && typeof stats === 'object' ? stats : {}), outJson: indexPath, outMd: mdPath }
    } finally {
      try { fs.rmSync(tmpJson, { force: true }) } catch { /* ignore */ }
      try { fs.rmSync(tmpMd, { force: true }) } catch { /* ignore */ }
    }
  }

  // ── 状态 ────────────────────────────────────────────────────────────────
  let running = false
  let generation = 0
  let startedAt = null
  let stoppedAt = null
  let intervalTimer = null
  let debounceTimer = null
  let debounceFirstAt = 0
  let recursiveBroken = false
  const watchers = new Map() // key -> { watcher, dir, recursive, fallback }

  let checkCount = 0
  let driftCount = 0
  let rebuildCount = 0
  let rebuildFailures = 0
  let skippedCount = 0
  let consecutiveFailures = 0
  let degraded = false
  let lastError = null
  let lastCheckAt = null
  let lastCheckReason = null
  let lastCheckDurationMs = null
  let lastResult = null
  let lastDrift = null
  let lastRebuildAt = null
  let lastRebuildOk = null
  let lastRebuildError = null
  let lastRebuildDurationMs = null
  let lastGoodAt = null
  let lastGoodSig = null
  let lastGoodError = null
  let lastGoodRestoredAt = null

  // ── last-good 备份/回填 ─────────────────────────────────────────────────
  function saveLastGood(raw) {
    try {
      const sig = sha256Text(raw)
      if (lastGoodSig === sig && fs.existsSync(lastGoodPath)) return
      atomicWriteFile(lastGoodPath, raw)
      lastGoodSig = sig
      lastGoodAt = new Date().toISOString()
      lastGoodError = null
    } catch (error) {
      lastGoodError = String(error?.message ?? error)
      log('warn', `[dsh-skill-router] watchdog: failed to save last-good index: ${lastGoodError}`)
    }
  }

  // ── 单次检查（同步；由 checkNow / 定时器 / watcher 防抖触发） ───────────────
  function runCheck(reason) {
    const startedMs = Date.now()
    const at = new Date().toISOString()
    checkCount++
    let result = null
    try {
      result = withFileLock(lockPath, () => {
        const innerStart = Date.now()
        const roots = resolveRoots()
        const disk = scanDiskRoots(roots)
        const idx = readIndexState(indexPath)
        if (idx.valid) saveLastGood(idx.raw)
        const drift = computeDrift(idx, disk)

        if (drift.drifted && autoRebuild) {
          rebuildCount++
          const t0 = Date.now()
          lastRebuildAt = new Date().toISOString()
          try {
            const rebuildResult = rebuild({
              reason, roots, indexPath, mdPath, lastGoodPath, lockPath, home, drift,
              previous: { exists: idx.exists, valid: idx.valid, error: idx.error ?? null },
            })
            if (rebuildResult && typeof rebuildResult.then === 'function') {
              // 同步 API：不能等待异步重建（也避免未处理的 Promise 拒绝）。
              if (typeof rebuildResult.catch === 'function') rebuildResult.catch(() => {})
              throw new Error('rebuild callback must be synchronous (returned a Promise)')
            }
            if (rebuildResult && typeof rebuildResult === 'object' && rebuildResult.ok === false) {
              throw new Error(typeof rebuildResult.error === 'string' ? rebuildResult.error : String(rebuildResult.reason ?? 'rebuild reported failure'))
            }
            const after = readIndexState(indexPath)
            if (!after.valid) throw new Error(`rebuild did not leave a valid index (${after.error ?? 'unknown'})`)
            lastRebuildOk = true
            lastRebuildError = null
            lastRebuildDurationMs = Date.now() - t0
            consecutiveFailures = 0
            degraded = false
            lastError = null
            saveLastGood(after.raw)
            const diskAfter = scanDiskRoots(roots)
            const rebuiltDrift = computeDrift(after, diskAfter)
            return {
              ok: true, at, reason, durationMs: Date.now() - innerStart,
              drift, drifted: true, rebuilt: true, rebuildAttempted: true, rebuildOk: true,
              rebuiltDrift, restoredFromLastGood: false,
              indexValid: true, indexMissing: false, indexInvalid: false,
              indexWasMissing: !idx.exists, indexWasInvalid: idx.exists && !idx.valid,
              rebuild: summarizeRebuild(rebuildResult),
            }
          } catch (error) {
            const message = String(error?.message ?? error)
            lastRebuildOk = false
            lastRebuildError = message
            lastRebuildDurationMs = Date.now() - t0
            rebuildFailures++
            consecutiveFailures++
            lastError = message
            log('warn', `[dsh-skill-router] watchdog rebuild failed: ${message}`)
            let cur = readIndexState(indexPath)
            let restoredFromLastGood = false
            if (!cur.valid) {
              const lg = readLastGood(lastGoodPath)
              if (lg.valid && typeof lg.raw === 'string') {
                try {
                  atomicWriteFile(indexPath, lg.raw)
                  restoredFromLastGood = true
                  lastGoodRestoredAt = new Date().toISOString()
                  cur = readIndexState(indexPath)
                } catch (restoreError) {
                  lastError = `${message}; last-good restore failed: ${String(restoreError?.message ?? restoreError)}`
                  log('warn', `[dsh-skill-router] watchdog last-good restore failed: ${String(restoreError?.message ?? restoreError)}`)
                }
              }
            }
            degraded = true
            return {
              ok: false, at, reason, durationMs: Date.now() - innerStart,
              drift, drifted: true, rebuilt: false, rebuildAttempted: true, rebuildOk: false,
              error: lastError, restoredFromLastGood,
              indexValid: cur.valid, indexMissing: !cur.exists,
              indexInvalid: cur.exists && !cur.valid,
              indexError: cur.valid ? null : (cur.error ?? null),
              indexWasMissing: !idx.exists, indexWasInvalid: idx.exists && !idx.valid,
            }
          }
        }

        degraded = drift.drifted || !idx.valid
        return {
          ok: true, at, reason, durationMs: Date.now() - innerStart,
          drift, drifted: drift.drifted, rebuilt: false, rebuildAttempted: false, rebuildOk: null,
          restoredFromLastGood: false,
          indexValid: idx.valid, indexMissing: !idx.exists,
          indexInvalid: idx.exists && !idx.valid,
          indexError: idx.valid ? null : (idx.error ?? null),
          ...(drift.drifted && !autoRebuild ? { note: 'drift detected; autoRebuild is disabled' } : {}),
        }
      }, { timeoutMs: lockTimeoutMs, staleMs: lockStaleMs })
    } catch (error) {
      if (error?.code === 'ELOCKED') {
        skippedCount++
        result = {
          ok: false, skipped: true, reason, at, durationMs: Date.now() - startedMs,
          error: 'lock-timeout', message: String(error?.message ?? error),
          drift: null, drifted: null, rebuilt: false, restoredFromLastGood: false,
        }
      } else {
        lastError = String(error?.message ?? error)
        result = {
          ok: false, reason, at, durationMs: Date.now() - startedMs,
          error: lastError, drift: null, drifted: null, rebuilt: false, restoredFromLastGood: false,
        }
        log('warn', `[dsh-skill-router] watchdog check failed: ${lastError}`)
      }
    }
    lastCheckAt = at
    lastCheckReason = reason
    lastCheckDurationMs = Date.now() - startedMs
    lastResult = result
    if (result && result.drifted) {
      driftCount++
      lastDrift = result.drift
    }
    if (result && result.drifted === false && result.indexValid) {
      // 一致状态：清理之前失败留下的 degraded 标记（lastRebuildOk/Errors 历史仍保留）
      degraded = false
    }
    if (running && useWatch) {
      try { reconcileWatchers() } catch (error) { log('warn', `[dsh-skill-router] watchdog watcher reconcile failed: ${String(error?.message ?? error)}`) }
    }
    return result
  }

  // ── watcher 管理 ────────────────────────────────────────────────────────
  function closeWatcher(key) {
    const entry = watchers.get(key)
    if (!entry) return
    watchers.delete(key)
    try { entry.watcher.close() } catch { /* ignore */ }
  }

  function closeAllWatchers() {
    for (const key of [...watchers.keys()]) closeWatcher(key)
  }

  function onFsEvent(gen, _dir, eventType, filename) {
    if (!running || gen !== generation) return
    try {
      scheduleDebounced(gen, `${eventType ?? 'change'}:${filename ? String(filename) : ''}`)
    } catch (error) {
      log('warn', `[dsh-skill-router] watchdog fs event handler failed: ${String(error?.message ?? error)}`)
    }
  }

  function addWatcher(key, dir, recursive) {
    let watcher
    const gen = generation
    try {
      watcher = fs.watch(dir, { persistent: false, recursive }, (eventType, filename) => onFsEvent(gen, dir, eventType, filename))
    } catch {
      return null
    }
    if (!watcher) return null
    const entry = { watcher, dir, recursive, fallback: !recursive }
    try {
      watcher.on('error', (error) => {
        try {
          log('warn', `[dsh-skill-router] watchdog fs.watch error on ${dir}: ${String(error?.message ?? error)}`)
          if (recursive) recursiveBroken = true
          if (watchers.get(key)?.watcher === watcher) closeWatcher(key)
        } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
    watchers.set(key, entry)
    return entry
  }

  function attachChildren(root) {
    let entries
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const childDir = path.join(root.dir, e.name)
      const key = `child:${childDir}`
      if (!watchers.has(key)) addWatcher(key, childDir, false)
    }
  }

  function reconcileWatchers() {
    if (!useWatch) return
    const roots = resolveRoots()
    const rootDirs = new Set(roots.map(r => r.dir))
    // 清理已移除根的 watcher / 子目录 watcher
    for (const [key, entry] of [...watchers]) {
      if (key.startsWith('root:')) {
        if (!rootDirs.has(entry.dir)) closeWatcher(key)
      } else if (key.startsWith('child:')) {
        const parent = path.dirname(entry.dir)
        const parentEntry = watchers.get(`root:${parent}`)
        if (!rootDirs.has(parent) || !parentEntry || !parentEntry.fallback) closeWatcher(key)
      }
    }
    for (const root of roots) {
      let st
      try { st = fs.statSync(root.dir) } catch { continue }
      if (!st.isDirectory()) continue
      const key = `root:${root.dir}`
      let entry = watchers.get(key)
      if (!entry) {
        if (!recursiveBroken) {
          entry = addWatcher(key, root.dir, true)
          if (!entry) recursiveBroken = true
        }
        if (!entry) entry = addWatcher(key, root.dir, false)
      }
      if (entry && entry.fallback) attachChildren(root)
      // 子目录清理（已删除/不再是目录）
      for (const [ckey, centry] of [...watchers]) {
        if (!ckey.startsWith('child:')) continue
        if (path.dirname(centry.dir) !== root.dir) continue
        let ok = true
        try { ok = fs.statSync(centry.dir).isDirectory() } catch { ok = false }
        if (!ok) closeWatcher(ckey)
      }
    }
  }

  function scheduleDebounced(gen, hint) {
    if (!running || gen !== generation) return
    const now = Date.now()
    if (!debounceTimer) debounceFirstAt = now
    else clearTimeout(debounceTimer)
    const elapsed = now - debounceFirstAt
    const delay = Math.max(0, Math.min(debounceMs, debounceMaxWaitMs - elapsed))
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      debounceFirstAt = 0
      if (!running || gen !== generation) return
      try {
        enqueueInternal('watch', gen, hint)
      } catch (error) {
        log('warn', `[dsh-skill-router] watchdog watch-triggered check failed: ${String(error?.message ?? error)}`)
      }
    }, delay)
    try { debounceTimer.unref?.() } catch { /* ignore */ }
  }

  function clearDebounce() {
    if (debounceTimer) { try { clearTimeout(debounceTimer) } catch { /* ignore */ } }
    debounceTimer = null
    debounceFirstAt = 0
  }

  function enqueueInternal(reason, gen, hint) {
    if (!running || gen !== generation) return null
    try {
      const result = runCheck(reason)
      if (hint) log('debug', `[dsh-skill-router] watchdog ${reason} check after ${hint}: drifted=${Boolean(result?.drifted)} rebuilt=${Boolean(result?.rebuilt)}`)
      return result
    } catch (error) {
      log('warn', `[dsh-skill-router] watchdog ${reason} check failed: ${String(error?.message ?? error)}`)
      return null
    }
  }

  function armInterval() {
    if (intervalTimer) { try { clearInterval(intervalTimer) } catch { /* ignore */ } ; intervalTimer = null }
    if (!(checkIntervalMs > 0)) return
    const gen = generation
    intervalTimer = setInterval(() => {
      try { enqueueInternal('interval', gen) } catch (error) {
        log('warn', `[dsh-skill-router] watchdog interval check failed: ${String(error?.message ?? error)}`)
      }
    }, checkIntervalMs)
    try { intervalTimer.unref?.() } catch { /* ignore */ }
  }

  // ── 公共 API ────────────────────────────────────────────────────────────
  /** 启动：同步做一次初始检查，再挂周期定时器与 fs.watch（可重复调用，幂等）。 */
  function start() {
    if (running) return api
    running = true
    generation++
    const gen = generation
    recursiveBroken = false
    startedAt = new Date().toISOString()
    stoppedAt = null
    if (useWatch) {
      try { reconcileWatchers() } catch (error) { log('warn', `[dsh-skill-router] watchdog initial watcher setup failed: ${String(error?.message ?? error)}`) }
    }
    armInterval()
    try { enqueueInternal('start', gen) } catch { /* never throw out of start */ }
    return api
  }

  /** 停止：清理定时器与所有 fs.watch，幂等。之后修改文件不会再触发检查。 */
  function stop() {
    if (intervalTimer) { try { clearInterval(intervalTimer) } catch { /* ignore */ } ; intervalTimer = null }
    clearDebounce()
    closeAllWatchers()
    if (running) {
      running = false
      stoppedAt = new Date().toISOString()
    }
    generation++
    return snapshot()
  }

  /** 手工检查一次：始终同步执行（即使未 start 也可用），返回检查结果对象，不抛异常。 */
  function checkNow(reason = 'manual') {
    try {
      return runCheck(String(reason ?? 'manual'))
    } catch (error) {
      // runCheck 内部已兜底；这里防御性兜底，保证调用方拿到对象
      const message = String(error?.message ?? error)
      log('warn', `[dsh-skill-router] watchdog checkNow failed: ${message}`)
      const at = new Date().toISOString()
      checkCount++
      lastCheckAt = at
      lastCheckReason = String(reason ?? 'manual')
      lastError = message
      degraded = true
      lastResult = { ok: false, at, reason: String(reason ?? 'manual'), error: message, drifted: null, rebuilt: false, restoredFromLastGood: false }
      return lastResult
    }
  }

  function snapshot() {
    let lastGoodAvailable = false
    try { lastGoodAvailable = fs.existsSync(lastGoodPath) } catch { lastGoodAvailable = false }
    return {
      version: 1,
      running,
      startedAt,
      stoppedAt,
      home,
      indexPath,
      mdPath,
      lockPath,
      lastGoodPath,
      lastGoodAvailable,
      lastGoodAt,
      lastGoodError,
      lastGoodRestoredAt,
      intervalMs: checkIntervalMs,
      debounceMs,
      debounceMaxWaitMs,
      watchEnabled: useWatch,
      autoRebuild,
      watcherCount: watchers.size,
      watchers: [...watchers.values()].map(w => ({ dir: w.dir, recursive: Boolean(w.recursive), fallback: Boolean(w.fallback) })),
      intervalActive: Boolean(intervalTimer),
      pendingDebounce: Boolean(debounceTimer),
      checkCount,
      driftCount,
      rebuildCount,
      rebuildFailures,
      skippedCount,
      consecutiveFailures,
      degraded,
      lastCheckAt,
      lastCheckReason,
      lastCheckDurationMs,
      lastCheck: clone(lastResult),
      lastDrift: clone(lastDrift),
      lastRebuildAt,
      lastRebuildOk,
      lastRebuildError,
      lastRebuildDurationMs,
      lastError,
    }
  }

  const api = {
    start,
    stop,
    dispose: stop,
    checkNow,
    snapshot,
    get running() { return running },
  }
  return api
}

function normalizeInterval(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (value === false || value === 0) return 0
  if (Number.isFinite(value) && value > 0) return value
  return fallback
}
