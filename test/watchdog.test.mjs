// watchdog 单测：全部在系统临时目录（临时 home / roots）运行，不读写真实 ~/.dsh。
// 覆盖：漂移检测（增/删/改/归档切换/无效文件忽略）、重建自愈、last-good 保留与失败回退、
//       锁超时跳过/过期锁接管/rebuild 内同锁可重入、fs.watch 防抖、周期巡检、stop/dispose 清理。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildIndex } from '../lib/indexer.js'
import { createWatchdog, LAST_GOOD_SUFFIX, WATCHDOG_LOCK_SUFFIX } from '../lib/watchdog.js'
import { readJsonSafe, withFileLock, atomicWriteJson } from '../lib/store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const storeUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'store.js')).href
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-router-watchdog-'))
const results = []
let envSeq = 0

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(cond, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start <= timeoutMs) {
    if (cond()) return
    await sleep(15)
  }
  throw new Error(`timeout after ${timeoutMs}ms waiting for ${label}`)
}

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, why: String(error?.stack ?? error) })
  }
}

function makeEnv(label) {
  const home = path.join(tmpRoot, `${String(++envSeq).padStart(2, '0')}-${label}`)
  const roots = [
    { id: 'user-dsh', dir: path.join(home, '.dsh', 'skills') },
    { id: 'user-agents', dir: path.join(home, '.agents', 'skills') },
  ]
  fs.mkdirSync(roots[0].dir, { recursive: true })
  fs.mkdirSync(roots[1].dir, { recursive: true })
  return {
    home, roots,
    root: roots[0].dir,
    indexPath: path.join(home, '.dsh', 'skills-INDEX.json'),
    mdPath: path.join(home, '.dsh', 'skills-INDEX.md'),
  }
}

function writeSkill(rootDir, name, opts = {}) {
  const dir = path.join(rootDir, name)
  fs.mkdirSync(dir, { recursive: true })
  const desc = opts.desc ?? `${name} skill description`
  const archived = opts.archived !== false
  const lines = ['---', `name: ${name}`, `description: ${desc}`]
  if (archived) lines.push('disable-model-invocation: true')
  lines.push('---', '', `# ${name}`, '', opts.body ?? `Body for ${name}.`, '')
  fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n'), 'utf8')
}

function fallbackBuild(env, ctx) {
  return buildIndex({ roots: ctx.roots, outJson: ctx.indexPath, outMd: ctx.mdPath, home: ctx.home })
}

function makeRebuild(env, state = {}) {
  state.calls = 0
  state.contexts = []
  state.mode = 'ok'
  function rebuild(ctx) {
    state.calls++
    state.contexts.push(ctx)
    switch (state.mode) {
      case 'throw': throw new Error('mock rebuild boom')
      case 'corrupt-then-throw':
        fs.writeFileSync(ctx.indexPath, '{ truncated and corrupt', 'utf8')
        throw new Error('mock rebuild corrupted index')
      case 'leave-invalid':
        fs.writeFileSync(ctx.indexPath, JSON.stringify({ groups: 'nope' }), 'utf8')
        return undefined
      case 'return-not-ok': return { ok: false, error: 'mock rebuild reported not-ok' }
      default: return fallbackBuild(env, ctx)
    }
  }
  rebuild.state = state
  return rebuild
}

function indexDoc(env) {
  return readJsonSafe(env.indexPath, null)
}

function indexNames(env) {
  const doc = indexDoc(env)
  const names = []
  for (const g of doc?.groups ?? []) for (const s of g?.skills ?? []) names.push(s.name)
  return names.sort()
}

function indexEntry(env, name) {
  const doc = indexDoc(env)
  for (const g of doc?.groups ?? []) for (const s of g?.skills ?? []) if (s.name === name) return s
  return null
}

try {
  // ── 1. 漂移检测与自愈 ─────────────────────────────────────────────────────
  await check('漂移检测：无漂移不重建；删除/新增/改描述/改正文/取消归档均被识别并自动重建自愈；无效技能与非归档技能不误报', () => {
    const env = makeEnv('drift')
    writeSkill(env.root, 'alpha')
    writeSkill(env.root, 'beta', { desc: 'beta original description' })
    writeSkill(env.root, 'visible', { archived: false }) // 未归档：默认 onlyArchived 索引不收，也不应算漂移
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    const rebuild = makeRebuild(env)
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: false, checkIntervalMs: 0, debounceMs: 30,
    })

    const r0 = wd.checkNow()
    assert.equal(r0.ok, true)
    assert.equal(r0.drifted, false, JSON.stringify(r0.drift))
    assert.equal(r0.rebuilt, false)
    assert.equal(rebuild.state.calls, 0)
    assert.equal(wd.snapshot().lastGoodAvailable, true, '有效的现有索引应被登记为 last-good')
    assert.equal(wd.snapshot().lastGoodAt !== null, true)
    assert.equal(wd.snapshot().lastGoodPath, env.indexPath + LAST_GOOD_SUFFIX)
    assert.equal(fs.readFileSync(wd.snapshot().lastGoodPath, 'utf8'), fs.readFileSync(env.indexPath, 'utf8'))

    // 删除技能
    fs.rmSync(path.join(env.root, 'alpha'), { recursive: true, force: true })
    const r1 = wd.checkNow()
    assert.equal(r1.drifted, true)
    assert.ok(r1.drift.reasons.includes('removed'))
    assert.ok(r1.drift.removed.some(x => x.name === 'alpha'))
    assert.equal(r1.rebuilt, true)
    assert.equal(r1.rebuildOk, true)
    assert.equal(r1.drifted && r1.rebuiltDrift.drifted, false, '重建后应立即验证无漂移')
    assert.deepEqual(indexNames(env), ['beta'])
    assert.equal(rebuild.state.calls, 1)

    // 新增归档技能
    writeSkill(env.root, 'gamma')
    const r2 = wd.checkNow()
    assert.equal(r2.drifted, true)
    assert.ok(r2.drift.reasons.includes('added'))
    assert.ok(r2.drift.added.some(x => x.name === 'gamma'))
    assert.equal(r2.rebuilt, true)
    assert.deepEqual(indexNames(env), ['beta', 'gamma'])
    assert.equal(rebuild.state.calls, 2)

    // 修改描述
    writeSkill(env.root, 'beta', { desc: 'beta changed description' })
    const r3 = wd.checkNow()
    assert.equal(r3.drifted, true)
    assert.ok(r3.drift.reasons.includes('changed'))
    assert.ok(r3.drift.changed.some(x => x.name === 'beta' && x.fields.includes('desc')))
    assert.equal(r3.rebuilt, true)
    assert.equal(indexEntry(env, 'beta').desc, 'beta changed description')
    assert.equal(rebuild.state.calls, 3)

    // 仅修改正文：索引条目带 sha256 时按内容哈希检测
    assert.equal(typeof indexEntry(env, 'beta').sha256, 'string', 'indexer 应写入 sha256 字段')
    writeSkill(env.root, 'beta', {
      desc: 'beta changed description',
      body: '# Beta\n\n## Brand New Heading\n\nA totally different body excerpt that changes indexed fields.\n',
    })
    const r4 = wd.checkNow()
    assert.equal(r4.drifted, true)
    assert.ok(r4.drift.changed.some(x => x.name === 'beta' && (x.fields.includes('sha256') || x.fields.includes('excerpt') || x.fields.includes('headings'))), JSON.stringify(r4.drift.changed))
    assert.equal(r4.rebuilt, true)
    assert.equal(indexEntry(env, 'beta').headings.includes('Brand New Heading'), true)
    assert.equal(rebuild.state.calls, 4)

    // 取消归档：索引里应被移除（onlyArchived 默认 true）
    writeSkill(env.root, 'gamma', { archived: false })
    const r5 = wd.checkNow()
    assert.equal(r5.drifted, true)
    assert.ok(r5.drift.changed.some(x => x.name === 'gamma' && x.fields.includes('archived')))
    assert.equal(r5.rebuilt, true)
    assert.deepEqual(indexNames(env), ['beta'])
    assert.equal(rebuild.state.calls, 5)

    // 无效技能（缺 description）：indexer 不收录，也不应触发漂移
    const badDir = path.join(env.root, 'broken-skill')
    fs.mkdirSync(badDir, { recursive: true })
    fs.writeFileSync(path.join(badDir, 'SKILL.md'), '---\nname: broken-skill\n---\nno description\n', 'utf8')
    const r6 = wd.checkNow()
    assert.equal(r6.drifted, false, JSON.stringify(r6.drift))
    assert.equal(r6.rebuilt, false)
    assert.equal(rebuild.state.calls, 5)

    const snap = wd.snapshot()
    assert.equal(snap.running, false)
    assert.equal(snap.checkCount, 7)
    assert.equal(snap.driftCount, 5)
    assert.equal(snap.rebuildCount, 5)
    assert.equal(snap.rebuildFailures, 0)
    assert.equal(snap.consecutiveFailures, 0)
    assert.equal(snap.degraded, false)
    assert.equal(snap.watcherCount, 0)
    assert.equal(snap.intervalActive, false)
    assert.equal(snap.pendingDebounce, false)
    assert.equal(snap.watchEnabled, false)
    assert.equal(snap.lastCheck.ok, true)
    assert.equal(snap.lastCheckReason, 'manual')
    assert.equal(snap.lastCheckAt !== null, true)
  })

  await check('索引缺失或损坏时自动重建恢复；销毁的索引重建前不误写 last-good', () => {
    const env = makeEnv('index-missing')
    writeSkill(env.root, 'alpha')
    const rebuild = makeRebuild(env)
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: false, checkIntervalMs: 0,
    })
    const r1 = wd.checkNow()
    assert.equal(r1.drifted, true)
    assert.equal(r1.drift.indexMissing, true)
    assert.ok(r1.drift.reasons.includes('index-missing'))
    assert.equal(r1.rebuilt, true)
    assert.equal(r1.indexWasMissing, true)
    assert.equal(r1.indexValid, true)
    assert.deepEqual(indexNames(env), ['alpha'])
    assert.equal(rebuild.state.calls, 1)
    assert.equal(wd.snapshot().lastGoodAvailable, true)

    // 损坏现有索引
    fs.writeFileSync(env.indexPath, '{ broken json', 'utf8')
    const r2 = wd.checkNow()
    assert.equal(r2.drifted, true)
    assert.equal(r2.drift.indexInvalid, true)
    assert.ok(r2.drift.reasons.includes('index-invalid'))
    assert.equal(r2.indexWasInvalid, true)
    assert.equal(r2.rebuilt, true)
    assert.equal(r2.indexValid, true)
    assert.deepEqual(indexNames(env), ['alpha'])
    assert.equal(rebuild.state.calls, 2)
    assert.equal(wd.snapshot().degraded, false)

    // 结构化校验：groups 存在但条目畸形也算损坏
    fs.writeFileSync(env.indexPath, JSON.stringify({ groups: [{ title: 'x', skills: [{ desc: 'no name' }] }] }), 'utf8')
    const r3 = wd.checkNow()
    assert.equal(r3.drift.indexInvalid, true)
    assert.equal(r3.rebuilt, true)
    assert.equal(r3.indexValid, true)
    assert.equal(rebuild.state.calls, 3)
  })

  // ── 2. last-good 保留与失败回退 ───────────────────────────────────────────
  await check('last-good：重建失败且索引损坏时回填上一份有效索引；成功重建后更新 last-good；索引仍有效时不覆盖', () => {
    const env = makeEnv('last-good')
    writeSkill(env.root, 'alpha')
    writeSkill(env.root, 'beta')
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    const rebuild = makeRebuild(env)
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: false, checkIntervalMs: 0,
    })
    const r0 = wd.checkNow()
    assert.equal(r0.drifted, false)
    const lastGoodPath = env.indexPath + LAST_GOOD_SUFFIX
    const initialIndexRaw = fs.readFileSync(env.indexPath, 'utf8')
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), initialIndexRaw)

    // A：索引被外部损坏 + 磁盘新增 gamma，mock 重建直接抛错 → 回填 last-good（旧的有效索引）
    fs.writeFileSync(env.indexPath, '{ corrupt', 'utf8')
    writeSkill(env.root, 'gamma')
    rebuild.state.mode = 'throw'
    const rA = wd.checkNow()
    assert.equal(rA.ok, false)
    assert.equal(rA.drift.indexInvalid, true)
    assert.equal(rA.rebuildAttempted, true)
    assert.equal(rA.rebuildOk, false)
    assert.match(rA.error, /mock rebuild boom/)
    assert.equal(rA.restoredFromLastGood, true)
    assert.equal(rA.indexValid, true)
    assert.deepEqual(indexNames(env), ['alpha', 'beta'], '回填的是 last-good，而不是未完成的新重建')
    assert.equal(fs.existsSync(env.indexPath), true)
    assert.equal(readJsonSafe(env.indexPath, null).groups.length > 0, true)
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), initialIndexRaw, '失败的重建不得破坏 last-good 文件')
    let snap = wd.snapshot()
    assert.equal(snap.degraded, true)
    assert.equal(snap.lastRebuildOk, false)
    assert.match(snap.lastRebuildError, /mock rebuild boom/)
    assert.equal(snap.rebuildFailures, 1)
    assert.equal(snap.consecutiveFailures, 1)
    assert.equal(snap.lastGoodRestoredAt !== null, true)

    // B：恢复正常重建 → 补上 gamma，并把 last-good 更新为新的有效索引
    rebuild.state.mode = 'ok'
    const rB = wd.checkNow()
    assert.equal(rB.rebuilt, true)
    assert.equal(rB.rebuildOk, true)
    assert.equal(rB.restoredFromLastGood, false)
    assert.deepEqual(indexNames(env), ['alpha', 'beta', 'gamma'])
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), fs.readFileSync(env.indexPath, 'utf8'))
    snap = wd.snapshot()
    assert.equal(snap.degraded, false)
    assert.equal(snap.consecutiveFailures, 0)
    assert.equal(snap.rebuildFailures, 1, '历史失败计数保留')
    assert.equal(snap.lastRebuildOk, true)
    assert.equal(snap.rebuildCount, 2)
    const gammaRaw = fs.readFileSync(lastGoodPath, 'utf8')
    assert.deepEqual(indexNames(env), ['alpha', 'beta', 'gamma'])

    // C：重建过程写坏索引后再抛错 + 磁盘新增 delta → 回填含 gamma 的 last-good，delta 不在其中
    fs.writeFileSync(env.indexPath, '{ already corrupt', 'utf8')
    writeSkill(env.root, 'delta')
    rebuild.state.mode = 'corrupt-then-throw'
    const rC = wd.checkNow()
    assert.equal(rC.ok, false)
    assert.equal(rC.rebuildOk, false)
    assert.equal(rC.restoredFromLastGood, true)
    assert.equal(rC.indexValid, true)
    assert.deepEqual(indexNames(env), ['alpha', 'beta', 'gamma'])
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), gammaRaw, 'last-good 仍是 C 之前的有效版本')
    assert.equal(fs.readFileSync(env.indexPath, 'utf8'), gammaRaw)
    assert.equal(wd.snapshot().rebuildFailures, 2)
    assert.equal(wd.snapshot().degraded, true)

    // D：重建「成功返回」但留下无效索引 → 视为失败并回填 last-good
    rebuild.state.mode = 'leave-invalid'
    const rD = wd.checkNow()
    assert.equal(rD.ok, false)
    assert.equal(rD.rebuildAttempted, true)
    assert.equal(rD.rebuildOk, false)
    assert.match(rD.error, /did not leave a valid index/)
    assert.equal(rD.restoredFromLastGood, true)
    assert.equal(rD.indexValid, true)
    assert.deepEqual(indexNames(env), ['alpha', 'beta', 'gamma'])
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), gammaRaw)
    assert.equal(wd.snapshot().rebuildFailures, 3)

    // E：当前索引仍有效时重建失败 → 保留现有有效索引，不标记 restoredFromLastGood
    rebuild.state.mode = 'throw'
    const beforeRaw = fs.readFileSync(env.indexPath, 'utf8')
    const rE = wd.checkNow()
    assert.equal(rE.ok, false)
    assert.equal(rE.rebuildOk, false)
    assert.equal(rE.restoredFromLastGood, false)
    assert.equal(rE.indexValid, true)
    assert.equal(fs.readFileSync(env.indexPath, 'utf8'), beforeRaw, '失败时不得覆盖仍有效的索引')
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), gammaRaw)
    assert.equal(wd.snapshot().rebuildFailures, 4)

    // F：rebuild 显式返回 {ok:false} 也按失败处理
    rebuild.state.mode = 'return-not-ok'
    const rF = wd.checkNow()
    assert.equal(rF.ok, false)
    assert.equal(rF.rebuildOk, false)
    assert.match(rF.error, /not-ok/)
    assert.equal(rF.restoredFromLastGood, false)
    assert.equal(rF.indexValid, true)
    assert.equal(wd.snapshot().rebuildFailures, 5)

    // G：恢复成功后补齐 delta、更新 last-good，连续失败归零
    rebuild.state.mode = 'ok'
    const rG = wd.checkNow()
    assert.equal(rG.rebuilt, true)
    assert.equal(rG.rebuildOk, true)
    assert.deepEqual(indexNames(env), ['alpha', 'beta', 'delta', 'gamma'])
    assert.equal(fs.readFileSync(lastGoodPath, 'utf8'), fs.readFileSync(env.indexPath, 'utf8'))
    snap = wd.snapshot()
    assert.equal(snap.degraded, false)
    assert.equal(snap.consecutiveFailures, 0)
    assert.equal(snap.lastRebuildOk, true)
    assert.equal(snap.rebuildFailures, 5)
  })

  // ── 3. 锁行为 ─────────────────────────────────────────────────────────────
  await check('watchdog 锁：锁被占用时 checkNow 超时跳过不抛错；过期锁可接管；rebuild 内重入同一锁不死锁；roots 可为函数', () => {
    const env = makeEnv('lock')
    writeSkill(env.root, 'alpha')
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    fs.rmSync(path.join(env.root, 'alpha'), { recursive: true, force: true })
    const state = {}
    let sawInsideLock = false
    function rebuild(ctx) {
      state.calls = (state.calls ?? 0) + 1
      state.lockPath = ctx.lockPath
      return withFileLock(ctx.lockPath, () => {
        sawInsideLock = fs.existsSync(ctx.lockPath)
        return fallbackBuild(env, ctx)
      }, { timeoutMs: 1000, pollMs: 3 })
    }
    const wd = createWatchdog({
      roots: () => env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: false, checkIntervalMs: 0, lockTimeoutMs: 40, lockStaleMs: 100,
    })
    const lockPath = env.indexPath + WATCHDOG_LOCK_SUFFIX
    assert.equal(wd.snapshot().lockPath, lockPath)
    const r1 = wd.checkNow()
    assert.equal(r1.ok, true)
    assert.equal(r1.rebuilt, true)
    assert.equal(sawInsideLock, true, 'rebuild 应能重入 watchdog 已持有的同一锁')
    assert.equal(state.lockPath, lockPath)
    assert.equal(fs.existsSync(lockPath), false, 'checkNow 结束后锁文件必须清理')
    assert.deepEqual(indexNames(env), [])

    // 新锁被外部持有：checkNow 超时返回 skipped 结果，不抛异常，不删除他人的锁
    writeSkill(env.root, 'beta')
    atomicWriteJson(lockPath, { token: 'external-holder', pid: 999999 })
    const before = state.calls
    const r2 = wd.checkNow('manual')
    assert.equal(r2.ok, false)
    assert.equal(r2.skipped, true)
    assert.equal(r2.error, 'lock-timeout')
    assert.equal(r2.rebuilt, false)
    assert.equal(state.calls, before)
    assert.equal(readJsonSafe(lockPath, null).token, 'external-holder')
    assert.equal(wd.snapshot().skippedCount, 1)
    assert.equal(indexNames(env).includes('beta'), false)

    // 过期锁：mtime 很旧，watchdog 应接管并完成重建
    const old = new Date(Date.now() - 5000)
    fs.utimesSync(lockPath, old, old)
    const r3 = wd.checkNow()
    assert.equal(r3.ok, true)
    assert.equal(r3.rebuilt, true)
    assert.equal(r3.rebuildOk, true)
    assert.ok(indexNames(env).includes('beta'))
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(wd.snapshot().skippedCount, 1)
    assert.equal(fs.readdirSync(path.dirname(lockPath)).filter(n => n.includes('.stale.')).length, 0)
  })

  await check('rebuild 回调返回 Promise 时按失败处理且无未捕获拒绝（同步契约）', async () => {
    const env = makeEnv('async-rebuild')
    writeSkill(env.root, 'alpha')
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    fs.rmSync(path.join(env.root, 'alpha'), { recursive: true, force: true })
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild: async () => { throw new Error('async rebuild rejected') },
      watch: false, checkIntervalMs: 0,
    })
    const r = wd.checkNow()
    assert.equal(r.ok, false)
    assert.equal(r.rebuildAttempted, true)
    assert.equal(r.rebuildOk, false)
    assert.match(r.error, /must be synchronous/)
    assert.equal(wd.snapshot().lastRebuildOk, false)
    // 给被拒绝的 Promise 一个宏任务时间；若有未处理拒绝，测试进程会收到 unhandledRejection 而失败
    await sleep(20)
    assert.equal(r.indexValid, true, '原索引仍有效，未被破坏')
  })

  // ── 4. fs.watch 防抖 + stop 清理 ──────────────────────────────────────────
  await check('fs.watch：突发文件变化经防抖只触发少量重建并自愈；stop 后 watcher/定时器清空且不再响应变化', async () => {
    const env = makeEnv('watch')
    writeSkill(env.root, 'alpha')
    writeSkill(env.root, 'beta', { desc: 'beta original description' })
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    const rebuild = makeRebuild(env)
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: true, debounceMs: 220, checkIntervalMs: 0,
    })
    wd.start()
    let snap = wd.snapshot()
    assert.equal(snap.running, true)
    assert.equal(snap.watchEnabled, true)
    assert.equal(snap.intervalActive, false)
    assert.equal(snap.watcherCount >= 1, true, '应至少为存在的技能根创建 watcher')
    assert.equal(rebuild.state.calls, 0, '启动时无漂移，不应重建')

    // 一次同步突发：多次修改 beta + 新增 gamma，远在一个防抖窗口内完成
    for (let i = 1; i <= 6; i++) writeSkill(env.root, 'beta', { desc: `beta burst ${i}` })
    writeSkill(env.root, 'gamma')
    await waitFor(() => indexNames(env).includes('gamma') && indexEntry(env, 'beta')?.desc === 'beta burst 6', 6000, 'watchdog 防抖后的自动重建')
    assert.ok(rebuild.state.calls >= 1)
    assert.ok(rebuild.state.calls <= 3, `防抖失效？7 次写入触发了 ${rebuild.state.calls} 次重建`)
    snap = wd.snapshot()
    assert.equal(snap.lastCheckReason, 'watch')
    assert.equal(snap.lastCheck.ok, true)
    assert.equal(snap.degraded, false)
    assert.equal(snap.driftCount >= 1, true)

    // stop：watcher 与定时器全部关闭
    wd.stop()
    snap = wd.snapshot()
    assert.equal(snap.running, false)
    assert.equal(snap.watcherCount, 0)
    assert.equal(snap.intervalActive, false)
    assert.equal(snap.pendingDebounce, false)
    assert.ok(snap.stoppedAt !== null)
    const checksAfterStop = snap.checkCount
    const callsAfterStop = rebuild.state.calls
    // stop 后继续改文件：不得再触发检查或重建
    writeSkill(env.root, 'delta')
    await sleep(450)
    snap = wd.snapshot()
    assert.equal(snap.checkCount, checksAfterStop, 'stop 后仍有检查活动')
    assert.equal(rebuild.state.calls, callsAfterStop, 'stop 后仍有重建活动')
    assert.equal(indexNames(env).includes('delta'), false)
    wd.stop() // 幂等
    assert.equal(wd.snapshot().watcherCount, 0)

    // 重新 start：恢复监听；在防抖到期前 stop 应取消待处理检查
    wd.start()
    snap = wd.snapshot()
    assert.equal(snap.running, true)
    assert.equal(snap.watcherCount >= 1, true)
    const checksAfterRestart = snap.checkCount
    const callsAfterRestart = rebuild.state.calls
    writeSkill(env.root, 'epsilon')
    // 立即 stop（此时 fs 事件即使已派发也仍在防抖等待中）
    wd.stop()
    await sleep(450)
    snap = wd.snapshot()
    assert.equal(snap.running, false)
    assert.equal(snap.watcherCount, 0)
    assert.equal(snap.pendingDebounce, false)
    assert.equal(snap.checkCount, checksAfterRestart, 'stop 应取消待处理的防抖检查')
    assert.equal(rebuild.state.calls, callsAfterRestart)
    assert.equal(indexNames(env).includes('epsilon'), false)
  })

  // ── 5. 周期巡检 + dispose ─────────────────────────────────────────────────
  await check('周期巡检：定时检查发现漂移自动重建；dispose 别名停止并清定时器，之后无检查/重建活动；start 幂等', async () => {
    const env = makeEnv('interval')
    writeSkill(env.root, 'alpha')
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    const rebuild = makeRebuild(env)
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: false, checkIntervalMs: 55,
    })
    wd.start()
    wd.start() // 幂等：不重复挂定时器/不重复初始检查
    let snap = wd.snapshot()
    assert.equal(snap.running, true)
    assert.equal(snap.intervalActive, true)
    assert.equal(snap.watcherCount, 0)
    assert.equal(snap.checkCount, 1, '重复 start 不应重复初始检查')
    assert.equal(rebuild.state.calls, 0)

    // 删除技能，等待周期巡检自动重建
    fs.rmSync(path.join(env.root, 'alpha'), { recursive: true, force: true })
    await waitFor(() => rebuild.state.calls >= 1 && !indexNames(env).includes('alpha'), 4000, '周期巡检自动重建')
    snap = wd.snapshot()
    assert.equal(snap.lastCheckReason, 'interval')
    assert.equal(snap.lastRebuildOk, true)
    assert.equal(snap.degraded, false)
    assert.equal(snap.running, true)

    // dispose（stop 别名）：清定时器
    const returned = wd.dispose()
    assert.equal(returned.running, false)
    snap = wd.snapshot()
    assert.equal(snap.running, false)
    assert.equal(snap.intervalActive, false)
    assert.equal(snap.watcherCount, 0)
    assert.equal(snap.pendingDebounce, false)
    const checksAtStop = snap.checkCount
    const callsAtStop = rebuild.state.calls
    await sleep(240) // > 4 个周期
    snap = wd.snapshot()
    assert.equal(snap.checkCount, checksAtStop, 'dispose 后周期定时器仍在触发检查')
    assert.equal(rebuild.state.calls, callsAtStop, 'dispose 后仍在重建')
    wd.dispose() // 幂等
    assert.equal(wd.snapshot().checkCount, checksAtStop)

    // 停止后仍可手工 checkNow（显式调用），然后可再次 start
    writeSkill(env.root, 'beta')
    const manual = wd.checkNow()
    assert.equal(manual.rebuilt, true)
    assert.deepEqual(indexNames(env), ['beta'])
    wd.start()
    snap = wd.snapshot()
    assert.equal(snap.running, true)
    assert.equal(snap.intervalActive, true)
    wd.stop()
  })

  // ── 6. 端到端：真实 rebuild 路径（不注入 rebuild，使用默认 buildIndex） ───────
  await check('默认 rebuild（不注入）也能自愈：使用内置 buildIndex 并更新 JSON/MD 与 last-good', () => {
    const env = makeEnv('default-rebuild')
    writeSkill(env.root, 'alpha')
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      watch: false, checkIntervalMs: 0,
    })
    writeSkill(env.root, 'beta')
    const r = wd.checkNow()
    assert.equal(r.ok, true)
    assert.equal(r.rebuilt, true)
    assert.equal(r.rebuildOk, true)
    assert.deepEqual(indexNames(env), ['alpha', 'beta'])
    assert.ok(fs.readFileSync(env.mdPath, 'utf8').includes('beta'))
    assert.equal(fs.readFileSync(env.indexPath + LAST_GOOD_SUFFIX, 'utf8'), fs.readFileSync(env.indexPath, 'utf8'))
    assert.equal(r.rebuild && typeof r.rebuild.indexed, 'number')
    assert.equal(r.rebuild.indexed, 2)
    assert.equal(r.rebuild.outJson, env.indexPath)
    assert.deepEqual(fs.readdirSync(path.dirname(env.indexPath)).filter(n => n.includes('.tmp-')), [], '默认重建的临时文件必须清理')
  })

  // ── 7. 老格式索引兼容（无 sha256/stat 字段）─────────────────────────────────
  await check('老格式索引（无 sha256/mtimeMs/size）仍能比对；正文变化经 headings/excerpt 兜底识别并升级为哈希索引', () => {
    const env = makeEnv('old-index')
    writeSkill(env.root, 'alpha', { desc: 'alpha old format' })
    buildIndex({ roots: env.roots, outJson: env.indexPath, outMd: env.mdPath, home: env.home })
    const doc = JSON.parse(fs.readFileSync(env.indexPath, 'utf8'))
    delete doc.schemaVersion
    for (const g of doc.groups) {
      for (const s of g.skills) { delete s.sha256; delete s.mtimeMs; delete s.size }
    }
    fs.writeFileSync(env.indexPath, JSON.stringify(doc, null, 2), 'utf8')
    const rebuild = makeRebuild(env)
    const wd = createWatchdog({
      roots: env.roots, indexPath: env.indexPath, mdPath: env.mdPath, home: env.home,
      rebuild, watch: false, checkIntervalMs: 0,
    })
    const r0 = wd.checkNow()
    assert.equal(r0.drifted, false, '老格式索引字段一致时不应误报漂移：' + JSON.stringify(r0.drift))
    assert.equal(rebuild.state.calls, 0)

    // 仅改正文（frontmatter description 不变），老索引只能靠 headings/excerpt 兜底
    writeSkill(env.root, 'alpha', {
      desc: 'alpha old format',
      body: '# Alpha\n\n## Legacy Detected Heading\n\nOld index has no hashes, so the excerpt fallback must notice this body change.\n',
    })
    const r1 = wd.checkNow()
    assert.equal(r1.drifted, true)
    const change = r1.drift.changed.find(x => x.name === 'alpha')
    assert.ok(change, JSON.stringify(r1.drift))
    assert.ok(change.fields.includes('excerpt') || change.fields.includes('headings'), JSON.stringify(change))
    assert.equal(r1.rebuilt, true)
    assert.equal(rebuild.state.calls, 1)
    assert.equal(typeof indexEntry(env, 'alpha').sha256, 'string', '重建后索引升级为带哈希的新格式')
    const r2 = wd.checkNow()
    assert.equal(r2.drifted, false)
    assert.equal(rebuild.state.calls, 1)
  })
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}

for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : '\n     ' + r.why.replace(/\n/g, '\n     ')}`)
const failed = results.filter(r => !r.ok).length
console.log(`\nwatchdog: ${results.length - failed}/${results.length} passed`)
process.exitCode = failed ? 1 : 0
