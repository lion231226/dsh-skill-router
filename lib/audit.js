// 审计日志（JSONL，按大小轮转）+ 进程内运行统计（纯 Node，无外部依赖）
//
// 审计默认路径：<home>/.dsh/skill-router/audit.jsonl（home 缺省为 DSH_SKILL_ROUTER_HOME 或 os.homedir()）。
// 轮转：写入前若「当前文件大小 + 本条字节数」超过 maxBytes，则 audit.jsonl → .1 → .2 → … → .keep。
// 并发：追加与轮转在同步锁文件（audit.jsonl.lock）保护下进行；锁超时后仍会以 O_APPEND 直接追加一行，保底不丢事件。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const DEFAULT_AUDIT_MAX_BYTES = 1024 * 1024
export const DEFAULT_AUDIT_KEEP = 3

function currentHome() {
  return process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
}

/** 解析审计文件路径：opts.file 优先，否则 <home>/.dsh/skill-router/audit.jsonl */
export function auditFilePath(opts = {}) {
  if (opts.file) return path.resolve(opts.file)
  return path.join(path.resolve(opts.home ?? currentHome()), '.dsh', 'skill-router', 'audit.jsonl')
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ }
}

const LOCK_RETRY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY'])

function unlinkWithRetrySync(file, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    try { fs.unlinkSync(file); return true } catch (error) {
      if (error?.code === 'ENOENT') return true
      if (!LOCK_RETRY_CODES.has(error?.code) || i === attempts - 1) return false
      sleepSync(4 * (i + 1))
    }
  }
  return false
}

/** 同步独占锁（'wx' 建锁文件），用于 append + rotate 的短临界区。 */
function withSyncLock(lockPath, fn, { timeoutMs = 1500, staleMs = 10000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const deadline = Date.now() + timeoutMs
  let fd = null
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: crypto.randomUUID(), at: Date.now() })) } catch { /* ignore */ }
      break
    } catch (error) {
      // Windows：锁文件刚被删除尚处 delete-pending 时，'wx' 可能短暂返回 EPERM/EBUSY；按竞争重试。
      const retryable = error?.code === 'EEXIST' || (process.platform === 'win32' && LOCK_RETRY_CODES.has(error?.code))
      if (!retryable) throw error
      try {
        const st = fs.statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) { unlinkWithRetrySync(lockPath); continue }
      } catch { continue }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const err = new Error(`appendAudit: lock timeout: ${lockPath}`)
        err.code = 'ELOCKED'
        throw err
      }
      sleepSync(Math.min(8, remaining))
    }
  }
  try { return fn() }
  finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
    unlinkWithRetrySync(lockPath)
  }
}

function normalizeEvent(event) {
  const ts = new Date().toISOString()
  if (event && typeof event === 'object' && !Array.isArray(event)) {
    return event.ts !== undefined ? { ...event } : { ts, ...event }
  }
  return { ts, kind: 'event', data: event === undefined ? null : event }
}

/** 轮转：删除最老一代，依次后移，当前文件改名为 .1。keep<=0 时直接丢弃当前文件内容。 */
function rotate(file, keep) {
  if (keep <= 0) {
    try { fs.rmSync(file, { force: true }) } catch { /* ignore */ }
    return
  }
  for (let i = keep; i >= 1; i--) {
    const dst = `${file}.${i}`
    try { fs.rmSync(dst, { force: true }) } catch { /* ignore */ }
    const src = i === 1 ? file : `${file}.${i - 1}`
    if (fs.existsSync(src)) {
      try { fs.renameSync(src, dst) } catch { /* 下一代轮转失败不影响本次追加 */ }
    }
  }
}

/**
 * 追加一条审计事件（JSONL）。自动补 ts（若事件没有 ts 字段）。
 * @param {object} event 事件对象（非对象会被包装成 {ts,kind:'event',data}）
 * @param {{home?:string,file?:string,maxBytes?:number,keep?:number,timeoutMs?:number}} [opts]
 * @returns {{ok:true,file:string,record:object,rotated:boolean,bytes:number}}
 */
export function appendAudit(event, opts = {}) {
  const file = auditFilePath(opts)
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : DEFAULT_AUDIT_MAX_BYTES
  const keep = Number.isFinite(opts.keep) && opts.keep >= 0 ? Math.floor(opts.keep) : DEFAULT_AUDIT_KEEP
  const record = normalizeEvent(event)
  const line = JSON.stringify(record) + '\n'
  const bytes = Buffer.byteLength(line, 'utf8')
  fs.mkdirSync(path.dirname(file), { recursive: true })

  let rotated = false
  const appendNow = () => {
    let size = 0
    try { size = fs.statSync(file).size } catch { size = 0 }
    if (size > 0 && size + bytes > maxBytes) {
      rotate(file, keep)
      rotated = true
    }
    fs.appendFileSync(file, line, 'utf8')
  }
  try {
    withSyncLock(`${file}.lock`, appendNow, { timeoutMs: opts.timeoutMs ?? 1500 })
  } catch (error) {
    if (error?.code !== 'ELOCKED') throw error
    // 锁竞争超时：退回 O_APPEND 单行追加（不做轮转），审计事件尽量不丢。
    try { fs.appendFileSync(file, line, 'utf8') } catch { throw error }
  }
  return { ok: true, file, record, rotated, bytes }
}

function parseLines(text, out) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    try {
      const value = JSON.parse(line)
      if (value && typeof value === 'object' && !Array.isArray(value)) out.push(value)
    } catch { /* 损坏行跳过，不影响其它记录 */ }
  }
  return out
}

/**
 * 读取审计事件（按时间顺序，旧 → 新），返回最近 limit 条。
 * @param {{home?:string,file?:string,limit?:number,includeRotated?:boolean,rotatedDepth?:number}} [opts]
 * @returns {object[]}
 */
export function readAudit(opts = {}) {
  const file = auditFilePath(opts)
  let limit = opts.limit === undefined ? 200 : opts.limit
  if (limit !== Infinity) {
    if (!Number.isFinite(limit)) limit = 200
    limit = Math.floor(limit)
    if (limit <= 0) return []
  }
  const events = []
  if (opts.includeRotated) {
    const depth = Number.isFinite(opts.rotatedDepth) && opts.rotatedDepth > 0 ? Math.floor(opts.rotatedDepth) : 10
    for (let i = depth; i >= 1; i--) {
      try { parseLines(fs.readFileSync(`${file}.${i}`, 'utf8'), events) } catch { /* 该代不存在 */ }
    }
  }
  try { parseLines(fs.readFileSync(file, 'utf8'), events) } catch { /* 缺失视为空 */ }
  return limit === Infinity ? events : events.slice(-limit)
}

/**
 * 进程内统计：record(kind, info) 累加；snapshot() 返回不可被外部修改影响的纯数据副本。
 * 快照结构：{version, startedAt, updatedAt, total, errors, byKind, durations, last}
 */
export function createStats() {
  const startedAt = new Date().toISOString()
  let updatedAt = startedAt
  let total = 0
  let errors = 0
  const byKind = Object.create(null)
  const durations = Object.create(null)
  const last = Object.create(null)

  function record(kind, info) {
    const now = new Date().toISOString()
    let k = kind
    let payload = info
    if (kind && typeof kind === 'object' && !Array.isArray(kind)) {
      payload = info === undefined ? kind : { ...kind, ...(info && typeof info === 'object' ? info : {}) }
      k = payload.kind
    }
    k = typeof k === 'string' && k.trim() ? k.trim() : 'unknown'
    total++
    byKind[k] = (byKind[k] ?? 0) + 1
    updatedAt = now
    const entry = { at: now }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      if (payload.ok === false || (payload.error !== undefined && payload.error !== null && payload.error !== false && payload.error !== '')) errors++
      if (Number.isFinite(payload.ms) && payload.ms >= 0) {
        const d = durations[k] ?? (durations[k] = { count: 0, totalMs: 0, maxMs: 0 })
        d.count++
        d.totalMs += payload.ms
        if (payload.ms > d.maxMs) d.maxMs = payload.ms
        entry.ms = payload.ms
      }
      if (payload.ok !== undefined) entry.ok = Boolean(payload.ok)
      if (Number.isFinite(payload.hits)) entry.hits = payload.hits
      if (typeof payload.reason === 'string') entry.reason = payload.reason
      if (payload.error !== undefined && payload.error !== null && payload.error !== false) {
        entry.error = typeof payload.error === 'string' ? payload.error : String(payload.error?.message ?? payload.error)
      }
      if (typeof payload.rebuilt === 'boolean') entry.rebuilt = payload.rebuilt
      if (typeof payload.drifted === 'boolean') entry.drifted = payload.drifted
    }
    last[k] = entry
    return { kind: k, at: now }
  }

  function snapshot() {
    const byKindCopy = {}
    for (const k of Object.keys(byKind)) byKindCopy[k] = byKind[k]
    const durationsCopy = {}
    for (const k of Object.keys(durations)) {
      const d = durations[k]
      durationsCopy[k] = {
        count: d.count,
        totalMs: Math.round(d.totalMs * 1000) / 1000,
        avgMs: d.count ? Math.round((d.totalMs / d.count) * 1000) / 1000 : 0,
        maxMs: d.maxMs,
      }
    }
    const lastCopy = {}
    for (const k of Object.keys(last)) lastCopy[k] = { ...last[k] }
    return { version: 1, startedAt, updatedAt, total, errors, byKind: byKindCopy, durations: durationsCopy, last: lastCopy }
  }

  function reset() {
    total = 0
    errors = 0
    for (const k of Object.keys(byKind)) delete byKind[k]
    for (const k of Object.keys(durations)) delete durations[k]
    for (const k of Object.keys(last)) delete last[k]
    updatedAt = new Date().toISOString()
  }

  return { record, snapshot, reset }
}
