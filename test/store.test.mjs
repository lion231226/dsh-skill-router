// store / audit / stats 单测：全部在系统临时目录内运行，不触碰真实 ~/.dsh。
// 无测试框架：每个 check 独立捕获异常，最后按失败数设置退出码。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  sha256File, sha256Text, atomicWriteFile, atomicWriteJson, readJsonSafe, withFileLock,
} from '../lib/store.js'
import { appendAudit, readAudit, auditFilePath, createStats } from '../lib/audit.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const storeUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'store.js')).href
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-router-store-'))
const results = []
let checkIndex = 0

function tempDir(label) {
  const dir = path.join(tmpRoot, `${String(++checkIndex).padStart(2, '0')}-${label}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, why: String(error?.stack ?? error) })
  }
}

function spawnNode(code) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code2 => resolve({ code: code2, stdout, stderr }))
  })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

try {
  // ── sha256 ────────────────────────────────────────────────────────────────
  await check('sha256Text 匹配 NIST 向量（abc / 空串）', () => {
    assert.equal(sha256Text('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    assert.equal(sha256Text(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    assert.equal(sha256Text(null), sha256Text(''))
    assert.equal(sha256Text('中文技能'), crypto.createHash('sha256').update('中文技能', 'utf8').digest('hex'))
  })

  await check('sha256File 按原始字节计算，缺失文件抛 ENOENT', () => {
    const dir = tempDir('sha')
    const file = path.join(dir, 'data.bin')
    const bytes = Buffer.from([0, 1, 2, 255, 0x41, 0x42])
    fs.writeFileSync(file, bytes)
    assert.equal(sha256File(file), crypto.createHash('sha256').update(bytes).digest('hex'))
    assert.notEqual(sha256File(file), sha256Text(bytes.toString('utf8')))
    assert.throws(() => sha256File(path.join(dir, 'missing.bin')), error => error?.code === 'ENOENT')
  })

  // ── atomicWriteFile / atomicWriteJson / readJsonSafe ──────────────────────
  await check('atomicWriteFile 创建目录、覆盖旧内容、不留临时文件', () => {
    const dir = tempDir('atomic')
    const file = path.join(dir, 'nested', 'deep', 'out.txt')
    const ret = atomicWriteFile(file, '第一版\n')
    assert.equal(ret, path.resolve(file))
    assert.equal(fs.readFileSync(file, 'utf8'), '第一版\n')
    atomicWriteFile(file, Buffer.from('第二版-buffer'))
    assert.equal(fs.readFileSync(file, 'utf8'), '第二版-buffer')
    atomicWriteFile(file, '')
    assert.equal(fs.readFileSync(file, 'utf8'), '')
    const names = fs.readdirSync(path.dirname(file))
    assert.deepEqual(names, ['out.txt'])
  })

  await check('atomicWriteFile 目标不可覆盖时抛错并清理临时文件', () => {
    const dir = tempDir('atomic-fail')
    const target = path.join(dir, 'is-a-dir')
    fs.mkdirSync(target)
    assert.throws(() => atomicWriteJson(target, { a: 1 }))
    assert.ok(fs.statSync(target).isDirectory())
    assert.deepEqual(fs.readdirSync(dir), ['is-a-dir'], '临时文件必须被清理')
  })

  await check('atomicWriteJson / readJsonSafe：往返、BOM、缺失/空/损坏回退', () => {
    const dir = tempDir('json')
    const file = path.join(dir, 'doc.json')
    const obj = { a: 1, nested: { list: [1, 2, '三'] }, s: '中文' }
    atomicWriteJson(file, obj)
    assert.deepEqual(readJsonSafe(file, 'FALLBACK'), obj)
    assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'))
    // 返回的是新解析对象，不与磁盘共享引用
    const got = readJsonSafe(file)
    got.a = 999
    assert.equal(readJsonSafe(file).a, 1)

    assert.equal(readJsonSafe(path.join(dir, 'missing.json'), 'MISS'), 'MISS')
    assert.equal(readJsonSafe(path.join(dir, 'missing.json')), null, '默认 fallback 为 null')
    const empty = path.join(dir, 'empty.json'); fs.writeFileSync(empty, '   \n')
    assert.deepEqual(readJsonSafe(empty, { fb: true }), { fb: true })
    const corrupt = path.join(dir, 'corrupt.json'); fs.writeFileSync(corrupt, '{"a": 1, ')
    assert.deepEqual(readJsonSafe(corrupt, { fb: true }), { fb: true })
    const bom = path.join(dir, 'bom.json'); fs.writeFileSync(bom, '\uFEFF{"ok":true}')
    assert.deepEqual(readJsonSafe(bom, null), { ok: true })
    assert.equal(readJsonSafe(dir, 'DIR'), 'DIR', '目录不可读时回退')
  })

  await check('atomicWriteJson 序列化失败不创建/不破坏目标文件', () => {
    const dir = tempDir('json-fail')
    const file = path.join(dir, 'keep.json')
    atomicWriteJson(file, { keep: 1 })
    const cyclic = {}; cyclic.self = cyclic
    assert.throws(() => atomicWriteJson(file, cyclic), TypeError)
    assert.deepEqual(readJsonSafe(file), { keep: 1 })
    assert.throws(() => atomicWriteJson(file, undefined), TypeError)
    assert.deepEqual(fs.readdirSync(dir), ['keep.json'])
  })

  // ── withFileLock ──────────────────────────────────────────────────────────
  await check('withFileLock 基本行为：临界区内存在锁、返回/异常透传、结束后删锁', () => {
    const dir = tempDir('lock-basic')
    const lock = path.join(dir, 'x.lock')
    let inside = false
    const ret = withFileLock(lock, () => {
      inside = fs.existsSync(lock)
      const meta = JSON.parse(fs.readFileSync(lock, 'utf8'))
      assert.equal(meta.pid, process.pid)
      assert.ok(meta.token)
      return 42
    })
    assert.equal(ret, 42)
    assert.equal(inside, true)
    assert.equal(fs.existsSync(lock), false)

    assert.throws(() => withFileLock(lock, () => { throw new Error('boom') }), /boom/)
    assert.equal(fs.existsSync(lock), false, '异常也必须释放锁')
  })

  await check('withFileLock 超时抛 ELOCKED，且不删除他人的锁', () => {
    const dir = tempDir('lock-timeout')
    const lock = path.join(dir, 'held.lock')
    atomicWriteFile(lock, JSON.stringify({ token: 'other-holder', pid: 999999 }))
    const t0 = Date.now()
    let error = null
    try { withFileLock(lock, () => 'never', { timeoutMs: 60, staleMs: 60000, pollMs: 5 }) }
    catch (e) { error = e }
    assert.ok(error, '应当超时抛错')
    assert.equal(error.code, 'ELOCKED')
    assert.ok(Date.now() - t0 >= 45, `等待时间过短: ${Date.now() - t0}ms`)
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'other-holder', '他人的锁必须保留')
    fs.unlinkSync(lock)
  })

  await check('withFileLock 接管过期锁，但不会接管新鲜锁', () => {
    const dir = tempDir('lock-stale')
    const lock = path.join(dir, 'stale.lock')
    atomicWriteFile(lock, JSON.stringify({ token: 'dead-process' }))
    const old = new Date(Date.now() - 5000)
    fs.utimesSync(lock, old, old) // mtime 5 秒前
    // fresh 判定：staleMs=60s 时不能抢
    assert.throws(() => withFileLock(lock, () => 'x', { timeoutMs: 25, staleMs: 60000, pollMs: 5 }), e => e.code === 'ELOCKED')
    // staleMs=100ms：可接管
    const value = withFileLock(lock, () => {
      const meta = JSON.parse(fs.readFileSync(lock, 'utf8'))
      assert.notEqual(meta.token, 'dead-process')
      return 'taken-over'
    }, { timeoutMs: 200, staleMs: 100, pollMs: 5 })
    assert.equal(value, 'taken-over')
    assert.equal(fs.existsSync(lock), false)
    const leftovers = fs.readdirSync(dir).filter(n => n.includes('.stale.'))
    assert.deepEqual(leftovers, [], '过期锁的临时重命名文件必须清理')
  })

  await check('withFileLock 释放前校验 token：被接管后不误删新持有者的锁', () => {
    const dir = tempDir('lock-token')
    const lock = path.join(dir, 'token.lock')
    withFileLock(lock, () => {
      // 模拟本持有者因临界区超时被外部接管：锁内容换成新 token
      fs.writeFileSync(lock, JSON.stringify({ token: 'new-owner' }))
    })
    assert.equal(fs.existsSync(lock), true, '旧持有者不应删除新锁')
    assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'new-owner')
    fs.unlinkSync(lock)
  })

  await check('withFileLock 同调用栈可重入（含不同锁嵌套），外层结束后才真正释放', () => {
    const dir = tempDir('lock-reentrant')
    const a = path.join(dir, 'a.lock')
    const b = path.join(dir, 'b.lock')
    const out = withFileLock(a, () => {
      assert.ok(fs.existsSync(a))
      const inner = withFileLock(a, () => {
        assert.ok(fs.existsSync(a), '内层执行期间外层锁仍在')
        return withFileLock(b, () => 'inner-ok')
      })
      assert.ok(fs.existsSync(a), '内层返回后外层锁仍在')
      assert.equal(fs.existsSync(b), false, '内层锁（不同路径）应已释放')
      return inner
    })
    assert.equal(out, 'inner-ok')
    assert.equal(fs.existsSync(a), false)
    // 内层抛错被外层接住：外层仍正常释放
    const swallowed = withFileLock(a, () => {
      try { withFileLock(a, () => { throw new Error('inner-fail') }) } catch { return 'caught' }
    })
    assert.equal(swallowed, 'caught')
    assert.equal(fs.existsSync(a), false)
  })

  // ── 跨进程并发：锁互斥 + 原子写不损坏 JSON ─────────────────────────────────
  await check('跨进程并发 withFileLock：4 进程 × 15 次读改写，最终计数精确为 60 且 JSON 无损坏', async () => {
    const dir = tempDir('lock-mp')
    const lock = path.join(dir, 'counter.lock')
    const target = path.join(dir, 'counter.json')
    atomicWriteJson(target, { count: 0 })
    const workers = 4
    const loops = 15
    const jobs = []
    for (let w = 0; w < workers; w++) {
      const code = [
        `import { withFileLock, readJsonSafe, atomicWriteJson } from ${JSON.stringify(storeUrl)}`,
        `const lock = ${JSON.stringify(lock)}`,
        `const target = ${JSON.stringify(target)}`,
        `const sab = new Int32Array(new SharedArrayBuffer(4))`,
        `for (let i = 0; i < ${loops}; i++) {`,
        `  withFileLock(lock, () => {`,
        `    const doc = readJsonSafe(target, { count: 0 })`,
        `    Atomics.wait(sab, 0, 0, 2)`,
        `    atomicWriteJson(target, { count: doc.count + 1 })`,
        `  }, { timeoutMs: 20000, pollMs: 3 })`,
        `}`,
        `process.stdout.write('done')`,
      ].join('\n')
      jobs.push(spawnNode(code))
    }
    const settled = await Promise.all(jobs)
    for (const r of settled) assert.equal(r.code, 0, `子进程失败: ${r.stderr}\n${r.stdout}`)
    const final = readJsonSafe(target, null)
    assert.deepEqual(final, { count: workers * loops })
    assert.equal(fs.existsSync(lock), false, '锁文件应已清理')
    assert.deepEqual(fs.readdirSync(dir).sort(), ['counter.json'], '不应残留锁或临时文件')
  })

  await check('跨进程并发 atomicWriteJson 期间读取方永远看到完整 JSON，无临时文件残留', async () => {
    const dir = tempDir('atomic-mp')
    const target = path.join(dir, 'state.json')
    atomicWriteJson(target, { writer: -1, seq: 0, items: Array.from({ length: 80 }, (_, k) => k) })
    let stop = false
    let reads = 0
    const reader = (async () => {
      while (!stop) {
        const doc = readJsonSafe(target, 'CORRUPT')
        assert.notEqual(doc, 'CORRUPT', `读到损坏/半截 JSON（第 ${reads + 1} 次读取）`)
        assert.equal(typeof doc.writer, 'number')
        assert.equal(doc.items.length, 80)
        assert.deepEqual(doc.items, Array.from({ length: 80 }, (_, k) => k))
        reads++
        await sleep(1)
      }
    })()
    const jobs = []
    for (let w = 0; w < 3; w++) {
      const code = [
        `import { atomicWriteJson } from ${JSON.stringify(storeUrl)}`,
        `const target = ${JSON.stringify(target)}`,
        `const items = Array.from({ length: 80 }, (_, k) => k)`,
        `for (let i = 0; i < 30; i++) atomicWriteJson(target, { writer: ${w}, seq: i, items })`,
        `process.stdout.write('done')`,
      ].join('\n')
      jobs.push(spawnNode(code))
    }
    const settled = await Promise.all(jobs)
    stop = true
    await reader
    for (const r of settled) assert.equal(r.code, 0, `子进程失败: ${r.stderr}`)
    assert.ok(reads > 0)
    const final = readJsonSafe(target, null)
    assert.equal(final.items.length, 80)
    assert.ok(final.writer >= 0 && final.writer < 3)
    assert.deepEqual(fs.readdirSync(dir), ['state.json'], '不得残留 .tmp 临时文件')
  })

  // ── audit ─────────────────────────────────────────────────────────────────
  await check('appendAudit / readAudit：自动 ts、JSONL、按时间顺序返回最近 limit 条', () => {
    const home = tempDir('audit-home')
    assert.equal(auditFilePath({ home }), path.join(path.resolve(home), '.dsh', 'skill-router', 'audit.jsonl'))
    const r1 = appendAudit({ kind: 'route', query: '测试一下', hits: 2, nested: { ok: true } }, { home })
    assert.equal(r1.ok, true)
    assert.equal(r1.rotated, false)
    assert.equal(r1.file, path.join(path.resolve(home), '.dsh', 'skill-router', 'audit.jsonl'))
    assert.equal(r1.record.kind, 'route')
    assert.ok(!Number.isNaN(Date.parse(r1.record.ts)))
    appendAudit({ ts: '2026-01-02T03:04:05.000Z', kind: 'load', name: 'demo' }, { home })
    appendAudit('plain-string-event', { home })
    const raw = fs.readFileSync(r1.file, 'utf8')
    assert.equal(raw.trim().split('\n').length, 3, '每条事件一行 JSONL')
    for (const line of raw.trim().split('\n')) assert.equal(typeof JSON.parse(line), 'object')

    const all = readAudit({ home })
    assert.equal(all.length, 3)
    assert.equal(all[0].kind, 'route')
    assert.equal(all[1].ts, '2026-01-02T03:04:05.000Z')
    assert.deepEqual(all[1], { ts: '2026-01-02T03:04:05.000Z', kind: 'load', name: 'demo' })
    assert.equal(all[2].kind, 'event')
    assert.equal(all[2].data, 'plain-string-event')
    assert.deepEqual(readAudit({ home, limit: 2 }).map(e => e.kind), ['load', 'event'])
    assert.deepEqual(readAudit({ home, limit: 1 }).map(e => e.kind), ['event'])
    assert.deepEqual(readAudit({ home, limit: 0 }), [])
    assert.equal(readAudit({ home, limit: Infinity }).length, 3)
    assert.deepEqual(readAudit({ home: tempDir('empty-home') }), [], '缺失审计文件返回空数组')
  })

  await check('readAudit 跳过损坏行与空行，不影响其它记录', () => {
    const home = tempDir('audit-corrupt')
    const file = auditFilePath({ home })
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, [
      JSON.stringify({ seq: 1 }),
      '{broken json',
      '',
      'not json at all',
      JSON.stringify({ seq: 2 }),
      '[1,2,3]',
      JSON.stringify({ seq: 3 }),
      '',
    ].join('\n'))
    assert.deepEqual(readAudit({ home }).map(e => e.seq), [1, 2, 3])
  })

  await check('appendAudit 轮转：超过 maxBytes 后滚动 .1/.2、遵守 keep、includeRotated 可读回旧代', () => {
    const home = tempDir('audit-rotate')
    const opts = { home, maxBytes: 160, keep: 2 }
    const pad = 'x'.repeat(48)
    let rotations = 0
    for (let seq = 1; seq <= 10; seq++) {
      const r = appendAudit({ seq, pad }, opts)
      if (r.rotated) rotations++
      assert.ok(fs.statSync(r.file).size <= 160, `当前文件超过 maxBytes: ${fs.statSync(r.file).size}`)
    }
    const file = auditFilePath({ home })
    assert.ok(rotations >= 8, `应多次轮转，实际 ${rotations}`)
    assert.ok(fs.existsSync(`${file}.1`))
    assert.ok(fs.existsSync(`${file}.2`))
    assert.equal(fs.existsSync(`${file}.3`), false, 'keep=2 不应保留第三代')
    // 每条约 80 字节，maxBytes=160：当前文件只保留最新 1 条，旧代各 1 条
    assert.deepEqual(readAudit({ home }).map(e => e.seq), [10])
    assert.deepEqual(readAudit({ home, includeRotated: true, rotatedDepth: 2 }).map(e => e.seq), [8, 9, 10])
    // 每个文件都是完整 JSONL（无半截行）
    for (const f of [file, `${file}.1`, `${file}.2`]) {
      for (const line of fs.readFileSync(f, 'utf8').trim().split('\n')) {
        assert.equal(typeof JSON.parse(line).seq, 'number')
      }
    }
    // keep=0：旧内容直接丢弃，只保留当前文件
    const home2 = tempDir('audit-rotate-zero')
    appendAudit({ seq: 'a', pad }, { home: home2, maxBytes: 120, keep: 0 })
    appendAudit({ seq: 'b', pad }, { home: home2, maxBytes: 120, keep: 0 })
    const f2 = auditFilePath({ home: home2 })
    assert.deepEqual(readAudit({ home: home2 }).map(e => e.seq), ['b'])
    assert.equal(fs.existsSync(`${f2}.1`), false)
  })

  await check('跨进程并发 appendAudit：4 进程 × 15 条，行完整不交错且全部可读', async () => {
    const home = tempDir('audit-mp')
    const auditUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'audit.js')).href
    const jobs = []
    for (let w = 0; w < 4; w++) {
      const code = [
        `import { appendAudit } from ${JSON.stringify(auditUrl)}`,
        `for (let i = 0; i < 15; i++) appendAudit({ writer: ${w}, seq: i, pad: 'y'.repeat(120) }, { home: ${JSON.stringify(home)}, maxBytes: 500000, timeoutMs: 20000 })`,
        `process.stdout.write('done')`,
      ].join('\n')
      jobs.push(spawnNode(code))
    }
    const settled = await Promise.all(jobs)
    for (const r of settled) assert.equal(r.code, 0, `子进程失败: ${r.stderr}`)
    const events = readAudit({ home, limit: Infinity })
    assert.equal(events.length, 60)
    const seen = new Set(events.map(e => `${e.writer}:${e.seq}`))
    assert.equal(seen.size, 60)
    for (const e of events) assert.equal(e.pad.length, 120, '行内容不得交错损坏')
    assert.equal(fs.existsSync(`${auditFilePath({ home })}.lock`), false, '审计锁文件应已清理')
  })

  // ── stats ─────────────────────────────────────────────────────────────────
  await check('createStats：按 kind 计数/耗时/错误/last，快照副本不可反向污染内部状态', () => {
    const stats = createStats()
    stats.record('route', { ms: 12.5, hits: 3, ok: true })
    stats.record('route', { ms: 7.5, hits: 0 })
    stats.record('load', { ok: false, error: 'denied' })
    stats.record('rebuild', { ms: 40, rebuilt: true, drifted: true })
    const s1 = stats.snapshot()
    assert.equal(s1.total, 4)
    assert.equal(s1.errors, 1)
    assert.deepEqual(s1.byKind, { route: 2, load: 1, rebuild: 1 })
    assert.equal(s1.durations.route.count, 2)
    assert.equal(s1.durations.route.totalMs, 20)
    assert.equal(s1.durations.route.avgMs, 10)
    assert.equal(s1.durations.route.maxMs, 12.5)
    assert.equal(s1.last.route.hits, 0)
    assert.equal(s1.last.load.ok, false)
    assert.equal(s1.last.load.error, 'denied')
    assert.equal(s1.last.rebuild.drifted, true)
    assert.ok(!Number.isNaN(Date.parse(s1.startedAt)))
    assert.ok(!Number.isNaN(Date.parse(s1.updatedAt)))

    // 修改快照不得影响内部状态
    s1.byKind.route = 999
    s1.last.route.ok = 'tampered'
    s1.durations.route.maxMs = -1
    stats.record('route', { ms: 0 })
    const s2 = stats.snapshot()
    assert.equal(s2.total, 5)
    assert.equal(s2.byKind.route, 3)
    assert.equal(s2.durations.route.count, 3)
    assert.equal(s2.durations.route.maxMs, 12.5)
    assert.equal(s2.last.route.ok, undefined)

    // 容错：对象形式、缺省 kind、非对象 info 不抛
    stats.record({ kind: 'watch', ms: 2, ok: true })
    stats.record('', null)
    stats.record(null, 'x')
    const s3 = stats.snapshot()
    assert.equal(s3.byKind.watch, 1)
    assert.equal(s3.byKind.unknown, 2)
    assert.equal(s3.total, 8)
    stats.reset()
    const s4 = stats.snapshot()
    assert.equal(s4.total, 0)
    assert.deepEqual(s4.byKind, {})
    assert.equal(s4.errors, 0)
  })
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}

for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : '\n     ' + r.why.replace(/\n/g, '\n     ')}`)
const failed = results.filter(r => !r.ok).length
console.log(`\nstore/audit/stats: ${results.length - failed}/${results.length} passed`)
process.exitCode = failed ? 1 : 0
