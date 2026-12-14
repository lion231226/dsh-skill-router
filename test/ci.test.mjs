// CI / hermetic 自测（0.5.0）：验证合成 fixture 生成器契约、可提交夹具不漂移，
// 以及在没有真实 ~/.dsh 索引/技能的临时 HOME 中，评测与环境敏感测试确实可以独立通过。
// 所有子进程只运行本地 node 脚本，不访问网络；临时目录在结束时清理。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateFixture, FIXTURE_MARKER, FIXTURE_MIN_ENTRIES } from '../tools/make-fixture.mjs'
import { EVAL_DATASET } from '../tools/eval-routing.mjs'
import { loadIndex, searchEntries } from '../lib/search.js'
import { routeTask } from '../lib/router.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-ci-'))
const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

/** 在指定（合成）HOME 中运行 node 子进程；env 覆盖 HOME/USERPROFILE/DSH_SKILL_ROUTER_HOME。 */
function runNode(args, { home, env = {}, unset = [] } = {}) {
  const childEnv = { ...process.env, ...env }
  if (home) {
    childEnv.HOME = home
    childEnv.USERPROFILE = home
    childEnv.DSH_SKILL_ROUTER_HOME = home
  }
  for (const key of unset) {
    for (const k of Object.keys(childEnv)) if (k.toLowerCase() === key.toLowerCase()) delete childEnv[k]
  }
  return execFileSync(process.execPath, args, {
    cwd: repoRoot, env: childEnv, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
  })
}

function passedCount(output) {
  const m = /(\d+)\/(\d+) passed/.exec(output)
  assert.ok(m, `输出缺少 "N/N passed": ${output.slice(-400)}`)
  assert.equal(m[1], m[2], `存在失败断言: ${output.split(/\r?\n/).filter(l => l.startsWith('FAIL')).join(' | ')}`)
  return Number(m[1])
}

const fixtureEnv = (home) => ({ home, env: { DSH_SKILL_ROUTER_FIXTURE: '1' } })

// 先通过 CLI 生成一个用于子进程验证的合成 HOME（同时验证 CLI 入口）。
const cliHome = path.join(tmpRoot, 'cli-home')
let cliOutput = ''
check('CLI：node tools/make-fixture.mjs --out <dir> 生成可用的合成 HOME', () => {
  cliOutput = runNode(['tools/make-fixture.mjs', '--out', cliHome], {
    env: { DSH_SKILL_ROUTER_FIXTURE: '' },
    unset: ['DSH_SKILL_ROUTER_HOME', 'DSH_SKILL_ROUTER_FIXTURE'],
  })
  assert.match(cliOutput, /fixture generated:/)
  assert.ok(fs.existsSync(path.join(cliHome, FIXTURE_MARKER)), '缺少 fixture 标记')
  assert.ok(fs.existsSync(path.join(cliHome, '.dsh', 'skills-INDEX.json')))
  assert.ok(fs.existsSync(path.join(cliHome, '.dsh', 'skills-INDEX.md')))
})

check('合成索引：schemaVersion 3、>= 360 条、覆盖最新评测集全部 expect 技能、结构与真实索引兼容', () => {
  const indexPath = path.join(cliHome, '.dsh', 'skills-INDEX.json')
  const doc = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
  assert.equal(doc.schemaVersion, 3)
  assert.equal(doc.generatedBy, 'tools/make-fixture.mjs')
  const entries = doc.groups.flatMap(g => g.skills)
  assert.ok(entries.length >= FIXTURE_MIN_ENTRIES, `条目只有 ${entries.length}`)
  assert.ok(entries.length > 300, '必须满足既有 >300 条规模断言')
  const names = entries.map(e => e.name)
  assert.equal(new Set(names).size, names.length, '技能名不应重复')
  const nameSet = new Set(names)
  let expectedCount = 0
  for (const item of EVAL_DATASET.clear) {
    assert.ok(Array.isArray(item.expect) && item.expect.length > 0, `clear 样本应保留 expect 数组: ${item.query}`)
    for (const expected of item.expect) {
      expectedCount++
      assert.ok(nameSet.has(expected), `合成索引缺少评测集期望技能 ${expected}（query=${item.query}）`)
    }
  }
  assert.ok(expectedCount >= 20, `评测集 clear 期望技能过少: ${expectedCount}`)
  for (const name of ['ab-test-setup', 'gsap-scrolltrigger', 'pricing-page', 'pptx-generator']) {
    assert.ok(nameSet.has(name), `缺少 search.test 依赖的合成技能 ${name}`)
  }
  // 路径必须是 HOME 相对路径，夹具才可跨机器提交且字节级确定。
  for (const e of entries) {
    if (e.name.startsWith('fixture-pad-')) {
      assert.equal(e.path, '', '填充条目不应指向不存在的绝对路径')
    } else {
      assert.equal(e.path, `.dsh/skills/${e.name}/SKILL.md`, `${e.name} 的索引路径应为 HOME 相对路径`)
      const full = path.join(cliHome, e.path)
      assert.ok(fs.existsSync(full), `${e.name} 缺少合成 SKILL.md`)
      assert.ok(e.sha256 && fs.readFileSync(full, 'utf8').length > 0, `${e.name} 缺少 sha256 或内容为空`)
    }
    assert.ok(typeof e.desc === 'string' && e.desc.length > 0)
    assert.ok(Array.isArray(e.headings))
    assert.equal(e.archived, true)
  }
  // lib/search.loadIndex 能直接加载该索引；既有 search.test 的 TDD / 测试口语查询仍有候选。
  const loaded = loadIndex({ indexJson: indexPath, indexMd: path.join(cliHome, '.dsh', 'skills-INDEX.md') })
  assert.equal(loaded.entries.length, entries.length)
  const abBody = fs.readFileSync(path.join(cliHome, '.dsh', 'skills', 'ab-test-setup', 'SKILL.md'), 'utf8')
    .replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '').trim()
  assert.ok(abBody.length > 500, `ab-test-setup 合成正文只有 ${abBody.length} 字符（search.test 要求 >500）`)
  for (const q of ['测试一下', '跑测试', '我们来测试一下', '帮我测试一下这个功能', '运行一下测试']) {
    assert.ok(searchEntries(loaded.entries, q, 8).length > 0, `合成索引对口语测试查询「${q}」无候选`)
  }
  for (const q of ['用 TDD 做一个新功能', '帮我给这个函数写个单元测试', '为这个功能补一条回归测试']) {
    assert.ok(searchEntries(loaded.entries, q, 20).some(h => /tdd|test-driven-development/.test(h.name)), `具体测试查询「${q}」应命中 TDD 技能`)
  }
  // 原始噪声样本在合成索引上也不应产生词面命中（复利对照必须为 0 条）。
  for (const q of EVAL_DATASET.noise ?? []) {
    const hits = searchEntries(loaded.entries, q, 8)
    assert.equal(hits.length, 0, `合成索引的噪声样本「${q}」不应命中：${hits.map(h => h.name).join(', ')}`)
  }
  // 0.5.0 元对话噪声门禁必须非空洞：合成索引里含「路由卡/插件/检查/测试」描述的真实风格技能，
  // 多数元噪声在纯词面检索上本来有候选，但 routeTask 必须全部跳过、不注入。
  const metaNoise = EVAL_DATASET.metaNoise ?? []
  if (metaNoise.length) {
    const rawLexical = metaNoise.filter(q => searchEntries(loaded.entries, q, 8).length > 0).length
    assert.ok(rawLexical >= Math.ceil(metaNoise.length * 0.8), `元噪声词面有候选的仅 ${rawLexical}/${metaNoise.length}，门禁意义不足`)
    for (const q of metaNoise) {
      const routed = routeTask(loaded.entries, q)
      assert.equal(routed.length, 0, `元噪声「${q}」不应注入候选：${routed.map(h => h.name).join(', ')}`)
    }
    console.log(`  metaNoise: rawLexicalHits=${rawLexical}/${metaNoise.length} routedInjected=0`)
  }
  console.log(`  fixture: entries=${entries.length} expectedNames=${expectedCount} coreSkills=${entries.filter(e => !e.name.startsWith('fixture-pad-')).length}`)
})

check('生成器确定性：重复生成字节一致，不同输出目录生成相同索引（可提交）', () => {
  const indexPath = path.join(cliHome, '.dsh', 'skills-INDEX.json')
  const mdPath = path.join(cliHome, '.dsh', 'skills-INDEX.md')
  const firstJson = fs.readFileSync(indexPath, 'utf8')
  const firstMd = fs.readFileSync(mdPath, 'utf8')
  const again = generateFixture({ outDir: cliHome, dataset: EVAL_DATASET })
  assert.equal(again.entries, FIXTURE_MIN_ENTRIES)
  assert.equal(fs.readFileSync(indexPath, 'utf8'), firstJson, '重复生成索引应字节一致')
  assert.equal(fs.readFileSync(mdPath, 'utf8'), firstMd, '重复生成 Markdown 应字节一致')
  const other = path.join(tmpRoot, 'other-home')
  generateFixture({ outDir: other, dataset: EVAL_DATASET })
  assert.equal(fs.readFileSync(path.join(other, '.dsh', 'skills-INDEX.json'), 'utf8'), firstJson, '不同目录生成索引应一致（路径为 HOME 相对路径）')
  assert.equal(fs.readFileSync(path.join(other, '.dsh', 'skills-INDEX.md'), 'utf8'), firstMd)
})

check('生成器拒绝写入非夹具非空目录，不删除用户文件', () => {
  const unsafe = path.join(tmpRoot, 'not-a-fixture')
  fs.mkdirSync(unsafe, { recursive: true })
  const keep = path.join(unsafe, 'user-notes.txt')
  fs.writeFileSync(keep, 'keep me', 'utf8')
  assert.throws(() => generateFixture({ outDir: unsafe, dataset: EVAL_DATASET }), /refusing to write fixture/)
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep me')
  assert.ok(!fs.existsSync(path.join(unsafe, '.dsh')), '拒绝后不应写入任何 .dsh 内容')
})

check('hermetic eval CLI：临时 HOME 中 node tools/eval-routing.mjs --json 通过且来源指向合成索引', () => {
  const out = runNode(['tools/eval-routing.mjs', '--json'], fixtureEnv(cliHome))
  const parsed = JSON.parse(out)
  assert.equal(parsed.passed, true, `失败: ${(parsed.failures ?? []).join('; ')}`)
  assert.deepEqual(parsed.failures, [])
  assert.equal(path.resolve(parsed.index.source), path.resolve(cliHome, '.dsh', 'skills-INDEX.json'))
  assert.ok(parsed.index.entries >= FIXTURE_MIN_ENTRIES)
  const t = parsed.thresholds
  assert.ok(t && typeof t === 'object', '缺少 thresholds')
  for (const key of ['top1Rate', 'top3Rate', 'vagueHitRate', 'testClarifyRate', 'genericClarifyRate', 'clarifyRecall', 'noClarifyAccuracy', 'skipAccuracy', 'clarifyAccuracy']) {
    assert.ok(typeof parsed.metrics[key] === 'number', `缺少指标 ${key}`)
    assert.ok(parsed.metrics[key] >= t[key], `${key}=${parsed.metrics[key]} < 阈值 ${t[key]}`)
  }
  // 0.5.0 新增门禁（若评测版本提供）：元噪声跳过与多意图覆盖也必须过阈值。
  if (t.metaSkipAccuracy != null) assert.ok(parsed.metrics.metaSkipAccuracy >= t.metaSkipAccuracy, `metaSkipAccuracy=${parsed.metrics.metaSkipAccuracy} < ${t.metaSkipAccuracy}`)
  if (t.multiIntentRate != null) assert.ok(parsed.metrics.multiIntentRate >= t.multiIntentRate, `multiIntentRate=${parsed.metrics.multiIntentRate} < ${t.multiIntentRate}`)
  assert.ok(parsed.metrics.top1Rate >= 0.8)
})

check('hermetic eval.test.mjs：真实索引缺失时走 fixture-explicit 分支并全部通过', () => {
  const out = runNode(['test/eval.test.mjs'], fixtureEnv(cliHome))
  assert.match(out, /eval mode: fixture-explicit/)
  const n = passedCount(out)
  assert.ok(n >= 17, `eval.test 断言数不应减少: ${n}`)
})

check('hermetic guard.test.mjs：fixture 模式下合成技能根全部 allow/block=0，真实隔离文件不被触碰', () => {
  const out = runNode(['test/guard.test.mjs'], fixtureEnv(cliHome))
  assert.match(out, /guard calibration mode: fixture/)
  assert.match(out, /合成 fixture \/ hermetic/)
  const stats = /"total":(\d+),"allow":(\d+),"warn":(\d+),"block":(\d+)/.exec(out)
  assert.ok(stats, '缺少合成语料校准统计')
  assert.ok(Number(stats[1]) >= 31, `合成技能根只扫描到 ${stats[1]} 个技能`)
  assert.equal(Number(stats[2]), Number(stats[1]), '合成技能应全部 allow')
  assert.equal(Number(stats[3]), 0, '合成技能不应 warn')
  assert.equal(Number(stats[4]), 0, '合成技能不应 block')
  const n = passedCount(out)
  assert.ok(n >= 36, `guard.test 断言数不应减少: ${n}`)
})

check('hermetic search.test.mjs：在合成索引上真实检索/加载断言全部通过', () => {
  const out = runNode(['test/search.test.mjs'], fixtureEnv(cliHome))
  assert.match(out, new RegExp(`"skills":${FIXTURE_MIN_ENTRIES}`))
  const n = passedCount(out)
  assert.ok(n >= 12, `search.test 断言数不应减少: ${n}`)
})

check('hermetic security-regressions.test.mjs：pre-step 热路径在合成索引副本上运行并通过', () => {
  const out = runNode(['test/security-regressions.test.mjs'], fixtureEnv(cliHome))
  assert.match(out, /pre-step 热路径:/)
  const n = passedCount(out)
  assert.ok(n >= 6, `security-regressions.test 断言数不应减少: ${n}`)
})

check('无真实 ~/.dsh 且未设 DSH_SKILL_ROUTER_HOME：eval.test 自动生成临时 fixture 并通过', () => {
  const emptyHome = path.join(tmpRoot, 'empty-home-eval')
  fs.mkdirSync(emptyHome, { recursive: true })
  assert.deepEqual(fs.readdirSync(emptyHome), [], '空 HOME 初始不应有 .dsh')
  const out = runNode(['test/eval.test.mjs'], {
    env: { HOME: emptyHome, USERPROFILE: emptyHome },
    unset: ['DSH_SKILL_ROUTER_HOME', 'DSH_SKILL_ROUTER_FIXTURE'],
  })
  assert.match(out, /eval mode: fixture-auto/)
  assert.ok(passedCount(out) >= 17)
  assert.deepEqual(fs.readdirSync(emptyHome), [], '自动模式不应把 fixture 写进 HOME')
})

check('无真实 ~/.dsh 且未设环境变量：guard.test 自动使用临时合成语料校准并通过', () => {
  const emptyHome = path.join(tmpRoot, 'empty-home-guard')
  fs.mkdirSync(emptyHome, { recursive: true })
  const out = runNode(['test/guard.test.mjs'], {
    env: { HOME: emptyHome, USERPROFILE: emptyHome },
    unset: ['DSH_SKILL_ROUTER_HOME', 'DSH_SKILL_ROUTER_FIXTURE'],
  })
  assert.match(out, /guard calibration mode: fixture/)
  assert.match(out, /合成 fixture \/ hermetic/)
  assert.ok(passedCount(out) >= 36)
})

check('仓库内可提交夹具 test/fixtures/home 与最新生成器输出一致（评测集变更后需重新生成）', () => {
  const committed = path.join(repoRoot, 'test', 'fixtures', 'home')
  assert.ok(fs.existsSync(path.join(committed, FIXTURE_MARKER)), '缺少 test/fixtures/home；请运行 node tools/make-fixture.mjs --out test/fixtures/home')
  const fresh = path.join(tmpRoot, 'fresh-compare')
  generateFixture({ outDir: fresh, dataset: EVAL_DATASET })
  const hint = '请运行 node tools/make-fixture.mjs --out test/fixtures/home 重新生成可提交夹具'
  assert.equal(
    fs.readFileSync(path.join(committed, '.dsh', 'skills-INDEX.json'), 'utf8'),
    fs.readFileSync(path.join(fresh, '.dsh', 'skills-INDEX.json'), 'utf8'),
    `test/fixtures/home/.dsh/skills-INDEX.json 与最新 EVAL_DATASET/概念表不一致；${hint}`,
  )
  assert.equal(
    fs.readFileSync(path.join(committed, '.dsh', 'skills-INDEX.md'), 'utf8'),
    fs.readFileSync(path.join(fresh, '.dsh', 'skills-INDEX.md'), 'utf8'),
    `test/fixtures/home/.dsh/skills-INDEX.md 已漂移；${hint}`,
  )
  const listSkills = (home) => fs.readdirSync(path.join(home, '.dsh', 'skills'), { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => e.name).sort()
  const committedSkills = listSkills(committed)
  assert.deepEqual(committedSkills, listSkills(fresh), `可提交夹具的技能目录集合已漂移；${hint}`)
  for (const name of committedSkills) {
    assert.equal(
      fs.readFileSync(path.join(committed, '.dsh', 'skills', name, 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(fresh, '.dsh', 'skills', name, 'SKILL.md'), 'utf8'),
      `可提交夹具技能 ${name} 的 SKILL.md 已漂移；${hint}`,
    )
  }
})

try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
