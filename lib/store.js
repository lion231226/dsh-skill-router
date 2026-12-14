// 基础存储层：sha256、原子写、文件锁、JSON 安全读（纯 Node，无外部依赖）
//
// 约定（全部同步 API，适配现有 manage/indexer 的同步调用链）：
//   - atomicWriteFile 先写同目录唯一临时文件并 fsync，再 rename 覆盖目标；读方永远看到完整文件。
//   - withFileLock 用 O_EXCL（'wx'）建锁文件；获取不到时用 Atomics.wait 短暂阻塞重试，到期抛
//     code='ELOCKED' 的错误并保证不残留本持有者的锁；超过 staleMs 的过期锁可被接管；释放前校验
//     token，不会误删别人的锁。同一同步调用栈内可重入（例如 watchdog 锁内调用 rebuild，rebuild
//     又锁同一路径）。fn 必须是同步函数：若返回 Promise，锁会在 fn 返回时释放，不覆盖其异步后续。
//   - readJsonSafe 对缺失、空文件、损坏 JSON 一律返回 fallback，不抛异常。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** 文本 SHA-256（UTF-8；传入 Buffer 时按原始字节哈希） */
export function sha256Text(text) {
  return crypto.createHash('sha256').update(text == null ? '' : text, 'utf8').digest('hex')
}

/** 文件内容 SHA-256（读取原始字节；文件缺失等错误原样抛出） */
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const LOCK_CONTENTION_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY'])

function sleepSync(ms) {
  if (!(ms > 0)) return
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* 极端环境下退化为不等待 */ }
}

/** 删除文件并短暂重试 Windows 上偶发的 EPERM/EBUSY（删除挂起、杀软扫描）。最终失败返回 false。 */
function unlinkWithRetry(file, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    try { fs.unlinkSync(file); return true } catch (error) {
      if (error?.code === 'ENOENT') return true
      if (!LOCK_CONTENTION_CODES.has(error?.code) || i === attempts - 1) return false
      sleepSync(4 * (i + 1))
    }
  }
  return false
}

/**
 * 原子写文件：临时文件 → fsync → rename 覆盖。失败时清理临时文件，原目标文件保持不变。
 * 返回解析后的目标绝对路径。
 */
export function atomicWriteFile(file, data) {
  if (typeof file !== 'string' || !file) throw new TypeError('atomicWriteFile requires a file path')
  const target = path.resolve(file)
  // Windows：多个进程同时 rename 覆盖同一目标会随机 EPERM。用模块私有短锁把写者串行化；
  // 其它平台 rename 天然原子，无需额外锁文件。
  if (process.platform === 'win32') {
    return withFileLock(`${target}.atomic.lock`, () => atomicWriteFileBody(target, data), { timeoutMs: 20000, staleMs: 60000, pollMs: 3 })
  }
  return atomicWriteFileBody(target, data)
}

function atomicWriteFileBody(target, data) {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  let fd = null
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8')
    let offset = 0
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset)
    }
    try { fs.fsyncSync(fd) } catch { /* 某些文件系统/虚拟盘不支持 fsync，不影响 rename 原子性 */ }
    fs.closeSync(fd)
    fd = null
    // Windows：目标正被其它进程读取（读句柄未共享 delete）或杀软扫描时 rename 会 EPERM/EBUSY。
    // 读方通常只短暂持句柄，但高频连续读取时 1ms 级重试可能一直撞上句柄；用逐步拉长的间隔
    // （3~11ms）让读方有机会关闭句柄，最多持续约 5s；仍失败则抛错并保留原目标与临时文件清理。
    const renameStart = Date.now()
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, target); break }
      catch (error) {
        if (!RENAME_RETRY_CODES.has(error?.code) || Date.now() - renameStart >= 5000) throw error
        sleepSync(3 + (attempt % 5) * 2)
      }
    }
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
    unlinkWithRetry(tmp)
    throw error
  }
  return target
}

/** 原子写 JSON（默认 2 空格缩进 + 末尾换行）。序列化失败时不触碰目标文件。 */
export function atomicWriteJson(file, obj, opts = {}) {
  const space = opts.space === undefined ? 2 : opts.space
  const text = JSON.stringify(obj, null, space)
  if (text === undefined) throw new TypeError('atomicWriteJson: value is not JSON-serializable')
  return atomicWriteFile(file, text + '\n')
}

/** 安全读 JSON：文件不存在、为空、损坏或不可读时返回 fallback（默认 null），绝不抛异常。 */
export function readJsonSafe(file, fallback = null) {
  try {
    let raw = fs.readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    if (!raw.trim()) return fallback
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

// ── 文件锁（同步） ────────────────────────────────────────────────────────────

const heldLocks = new Set()

function makeLockError(lockPath, timeoutMs) {
  const error = new Error(`withFileLock: timeout after ${timeoutMs}ms waiting for ${lockPath}`)
  error.code = 'ELOCKED'
  error.lockPath = lockPath
  return error
}

/**
 * 尝试摘掉过期锁：先 rename 到私有旧锁路径，再确认它确实仍过期，避免误删别人刚建立的新锁。
 * 返回 true 表示已清理一个过期锁（调用方应立刻重试获取）。
 */
function tryBreakStale(lockPath, staleMs) {
  let stat
  try { stat = fs.statSync(lockPath) } catch { return false }
  if (Date.now() - stat.mtimeMs <= staleMs) return false
  const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  try { fs.renameSync(lockPath, stalePath) } catch { return false }
  let stillStale = false
  try {
    const st2 = fs.statSync(stalePath)
    stillStale = Date.now() - st2.mtimeMs > staleMs
  } catch { stillStale = false }
  if (!stillStale) {
    // 极小概率误拿了并发者刚重建的新锁：尽量放回原处，不删除。
    try {
      if (!fs.existsSync(lockPath)) fs.renameSync(stalePath, lockPath)
      else fs.unlinkSync(stalePath)
    } catch { try { fs.unlinkSync(stalePath) } catch { /* ignore */ } }
    return false
  }
  unlinkWithRetry(stalePath)
  return true
}

/**
 * 同步文件锁：在独占锁下执行同步函数 fn，返回值透传；异常在释放锁后重抛。
 * @param {string} lockPath 锁文件路径
 * @param {() => any} fn 同步临界区
 * @param {{timeoutMs?:number, staleMs?:number, pollMs?:number}} [opts]
 *   timeoutMs 默认 5000（超时抛 code='ELOCKED' 的错误）；staleMs 默认 30000（<=0 表示不接管过期锁）；
 *   pollMs 默认 15。
 */
export function withFileLock(lockPath, fn, opts = {}) {
  if (typeof lockPath !== 'string' || !lockPath) throw new TypeError('withFileLock: lockPath must be a non-empty string')
  if (typeof fn !== 'function') throw new TypeError('withFileLock: fn must be a function')
  const abs = path.resolve(lockPath)
  // 同一同步调用栈已持有该锁（watchdog 锁内调用 rebuild，rebuild 内又锁同一路径）：直接重入。
  if (heldLocks.has(abs)) return fn()

  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(0, opts.timeoutMs) : 5000
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : 30000
  const pollMs = Number.isFinite(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 15
  fs.mkdirSync(path.dirname(abs), { recursive: true })

  const token = crypto.randomUUID()
  const deadline = Date.now() + timeoutMs
  let acquired = false
  while (!acquired) {
    try {
      const fd = fs.openSync(abs, 'wx', 0o600)
      try {
        fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }))
        try { fs.fsyncSync(fd) } catch { /* ignore */ }
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
    } catch (error) {
      // Windows 上刚被删除、仍处 delete-pending 的锁文件可能让 'wx' 返回 EPERM/EBUSY：按竞争重试。
      const retryable = error?.code === 'EEXIST' || (process.platform === 'win32' && LOCK_CONTENTION_CODES.has(error?.code))
      if (!retryable) throw error
      if (staleMs > 0 && tryBreakStale(abs, staleMs)) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const lockError = makeLockError(abs, timeoutMs)
        lockError.cause = error
        throw lockError
      }
      sleepSync(Math.min(pollMs, Math.max(1, remaining)))
    }
  }

  heldLocks.add(abs)
  try {
    return fn()
  } finally {
    heldLocks.delete(abs)
    try {
      const raw = fs.readFileSync(abs, 'utf8')
      if (JSON.parse(raw)?.token === token) unlinkWithRetry(abs)
    } catch { /* 锁已不在，或已被当作过期锁接管：都不删别人的锁 */ }
  }
}
