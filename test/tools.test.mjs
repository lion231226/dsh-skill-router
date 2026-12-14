// 单测：索引重建 / 归档恢复（含账本校验）/ 项目级提升与撤销 / 来源归因
// 全部在临时目录里跑，不触碰真实 HOME。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { buildIndex, parseSkillFrontmatter, classifyFamily } from '../lib/indexer.js'
import { archiveSkills, restoreSkills, promoteSkill, demoteSkill, readLedger, backfillFromManifest } from '../lib/manage.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-test-'))
const home = path.join(tmp, 'home')
const project = path.join(tmp, 'proj')
const userRoot = { id: 'user-dsh', dir: path.join(home, '.dsh', 'skills') }
const agentsRoot = { id: 'user-agents', dir: path.join(home, '.agents', 'skills') }
const ledgerPath = path.join(home, '.dsh', 'skill-router', 'ledger.json')
const outJson = path.join(home, '.dsh', 'skills-INDEX.json')
const outMd = path.join(home, '.dsh', 'skills-INDEX.md')
const sidecar = path.join(home, '.dsh', 'dsh-skill-hub.json')

function writeSkill(root, name, { disabled = false, desc = `does ${name}`, extra = '' } = {}) {
  const dir = path.join(root.dir, name)
  fs.mkdirSync(dir, { recursive: true })
  const flag = disabled ? 'disable-model-invocation: true\n' : ''
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n${flag}---\n\n# ${name}\n${extra}`, 'utf8')
  return path.join(dir, 'SKILL.md')
}

// 夹具
const alphaFile = writeSkill(userRoot, 'alpha-skill', { extra: 'asset' })
fs.writeFileSync(path.join(path.dirname(alphaFile), 'notes.txt'), 'x', 'utf8')
writeSkill(userRoot, 'beta-skill', { disabled: true })
writeSkill(agentsRoot, 'gamma-skill', { disabled: true })
fs.mkdirSync(path.join(userRoot.dir, 'broken-skill'), { recursive: true })
fs.writeFileSync(path.join(userRoot.dir, 'broken-skill', 'SKILL.md'), 'no frontmatter here', 'utf8')
fs.mkdirSync(path.join(home, '.dsh'), { recursive: true })
fs.writeFileSync(sidecar, JSON.stringify({
  sources: [{ repo: 'acme/repo', ref: 'v1.2.3', commitSha: 'abcdef1234567890', skills: ['alpha-skill', 'beta-skill'] }],
}), 'utf8')

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}
const rebuild = (extra = {}) => buildIndex({ roots: [userRoot, agentsRoot], home, sidecarPath: sidecar, outJson, outMd, ...extra })

// 1. frontmatter / 分类
check('parseSkillFrontmatter 识别归档标记与块描述', () => {
  const a = parseSkillFrontmatter('---\nname: x\ndescription: |\n  line one\n  line two\ndisable-model-invocation: true\n---\n')
  assert.equal(a.ok, true)
  assert.equal(a.disabled, true)
  assert.equal(a.description, 'line one line two')
  const b = parseSkillFrontmatter('nope')
  assert.equal(b.ok, false)
})
check('classifyFamily 归类', () => {
  assert.equal(classifyFamily('html-ppt-pitch-deck'), '幻灯片 / PPT / Deck')
  assert.equal(classifyFamily('gsap-scrolltrigger'), '其他')
})

// 2. 索引重建（只收归档）
check('rebuild 只收已归档技能 + 无效文件被报告', () => {
  const s = rebuild()
  assert.equal(s.indexed, 2, `indexed=${s.indexed}`)
  assert.equal(s.invalid, 1, `invalid=${s.invalid}`)
  const doc = JSON.parse(fs.readFileSync(outJson, 'utf8'))
  const names = doc.groups.flatMap(g => g.skills.map(x => x.name)).sort()
  assert.deepEqual(names, ['beta-skill', 'gamma-skill'])
})
check('rebuild include_catalog 时收全部有效技能', () => {
  const s = rebuild({ onlyArchived: false })
  assert.equal(s.indexed, 3, `indexed=${s.indexed}`)
  rebuild()
})

// 3. 来源归因
check('来源归因写入 JSON 与 Markdown', () => {
  archiveSkills('alpha-skill', { roots: [userRoot, agentsRoot], ledgerPath })
  const s = rebuild()
  assert.equal(s.attributed, 2, `attributed=${s.attributed}`)
  const doc = JSON.parse(fs.readFileSync(outJson, 'utf8'))
  const alpha = doc.groups.flatMap(g => g.skills).find(x => x.name === 'alpha-skill')
  assert.equal(alpha.source.repo, 'acme/repo')
  assert.equal(alpha.source.commit, 'abcdef1234567890')
  const md = fs.readFileSync(outMd, 'utf8')
  assert.match(md, /来源: `acme\/repo#v1\.2\.3 @abcdef1`/)
})

// 4. 归档 → 恢复（含 hash 校验）
check('归档幂等，且账本记录改前 hash', () => {
  const again = archiveSkills('alpha-skill', { roots: [userRoot, agentsRoot], ledgerPath })
  assert.equal(again.results[0].already, true)
  const before = fs.readFileSync(alphaFile, 'utf8')
  assert.match(before, /^---\ndisable-model-invocation: true\n/)
  const ledger = readLedger(ledgerPath)
  const rec = ledger.entries.filter(e => e.name === 'alpha-skill' && e.action === 'archive')
  assert.equal(rec.length, 1, '重复归档不应重复记账')
})
check('恢复把文件还原到改前内容', () => {
  const res = restoreSkills('alpha-skill', { ledgerPath })
  assert.equal(res.ok, true, JSON.stringify(res.results))
  const text = fs.readFileSync(alphaFile, 'utf8')
  assert.equal(text, '---\nname: alpha-skill\ndescription: does alpha-skill\n---\n\n# alpha-skill\nasset')
})
check('文件被外部改动后恢复被拒绝（不吞用户编辑）', () => {
  archiveSkills('alpha-skill', { roots: [userRoot, agentsRoot], ledgerPath })
  fs.writeFileSync(alphaFile, fs.readFileSync(alphaFile, 'utf8') + '\nuser edit\n', 'utf8')
  const res = restoreSkills('alpha-skill', { ledgerPath })
  assert.equal(res.ok, false)
  assert.match(res.results[0].reason, /changed since archive/)
  // 清理：手工去掉标记行，回到可用态
  fs.writeFileSync(alphaFile, fs.readFileSync(alphaFile, 'utf8').replace(/^disable-model-invocation: true\n/m, ''), 'utf8')
})

// 5. 项目级提升 / 撤销
check('promote 复制整目录到项目并记账', () => {
  fs.mkdirSync(project, { recursive: true })
  const res = promoteSkill('alpha-skill', { roots: [userRoot, agentsRoot], projectRoot: project, ledgerPath })
  assert.equal(res.ok, true, res.reason)
  assert.ok(fs.existsSync(path.join(res.dest, 'SKILL.md')))
  assert.ok(fs.existsSync(path.join(res.dest, 'notes.txt')), '资源文件应一起复制')
})
check('promote 目标已存在时拒绝', () => {
  const res = promoteSkill('alpha-skill', { roots: [userRoot, agentsRoot], projectRoot: project, ledgerPath })
  assert.equal(res.ok, false)
  assert.match(res.reason, /already exists/)
})
check('promote 超过文件数上限时拒绝', () => {
  const res = promoteSkill('alpha-skill', { roots: [userRoot, agentsRoot], projectRoot: path.join(tmp, 'p2'), ledgerPath, maxFiles: 0 })
  assert.equal(res.ok, false)
  assert.match(res.reason, /files \(limit 0\)/)
})
check('demote 只删账本记录过的那份', () => {
  const res = demoteSkill('alpha-skill', { projectRoot: project, ledgerPath })
  assert.equal(res.ok, true, res.reason)
  assert.equal(fs.existsSync(path.join(project, '.dsh', 'skills', 'alpha-skill')), false)
  const again = demoteSkill('alpha-skill', { projectRoot: project, ledgerPath })
  assert.equal(again.ok, false)
})

// 6. 外部清单回填账本（让外部脚本归档过的技能也能 restore）
check('backfill 从 manifest 回填账本后可以 restore', () => {
  const deltaFile = writeSkill(userRoot, 'delta-skill', { disabled: true, desc: 'delta desc' })
  const manifestPath = path.join(tmp, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify({
    entries: [{ name: 'delta-skill', root: 'user-dsh', rel: 'delta-skill/SKILL.md' }],
  }), 'utf8')

  const first = backfillFromManifest(manifestPath, { home, ledgerPath })
  assert.equal(first.ok, true, first.reason)
  assert.equal(first.added, 1, `added=${first.added}`)
  assert.equal(first.missing, 0)

  const res = restoreSkills('delta-skill', { ledgerPath })
  assert.equal(res.ok, true, JSON.stringify(res.results))
  const text = fs.readFileSync(deltaFile, 'utf8')
  assert.doesNotMatch(text, /disable-model-invocation/)
  assert.equal(text, '---\nname: delta-skill\ndescription: delta desc\n---\n\n# delta-skill\n')

  const second = backfillFromManifest(manifestPath, { home, ledgerPath })
  assert.equal(second.added, 0)
  assert.ok(second.already >= 1, '重复回填应识别为已存在')
})

// 7. 0.4.0 索引字段：sha256/mtimeMs/size、排除隔离项、upstreams 覆盖旧 sidecar
check('0.4.0 rebuild 写入 sha256/mtimeMs/size，排除项被过滤，归因覆盖生效', () => {
  archiveSkills('beta-skill', { roots: [userRoot, agentsRoot], ledgerPath })
  const doc0 = rebuild()
  assert.equal(doc0.excluded, 0)
  const raw = JSON.parse(fs.readFileSync(outJson, 'utf8'))
  assert.equal(raw.schemaVersion, 3)
  const skills = raw.groups.flatMap(g => g.skills)
  const beta = skills.find(s => s.name === 'beta-skill')
  assert.ok(beta, 'beta-skill 应在索引中')
  const expectedSha = crypto.createHash('sha256').update(fs.readFileSync(beta.path, 'utf8'), 'utf8').digest('hex')
  assert.equal(beta.sha256, expectedSha)
  assert.match(beta.dirSha256, /^[0-9a-f]{64}$/)
  assert.equal(typeof beta.mtimeMs, 'number')
  assert.equal(beta.size, fs.statSync(beta.path).size)
  // 来源覆盖：即使旧 sidecar 说 acme/repo，upstreams 覆盖后应用新 commit
  const s = buildIndex({
    roots: [userRoot, agentsRoot], home, sidecarPath: sidecar, outJson, outMd,
    attributionOverrides: new Map([['beta-skill', { repo: 'new/repo', ref: 'main', commit: 'deadbeefcafebabe' }]]),
  })
  const raw2 = JSON.parse(fs.readFileSync(outJson, 'utf8'))
  const b2 = raw2.groups.flatMap(g => g.skills).find(x => x.name === 'beta-skill')
  assert.equal(s.attributed >= 1, true)
  assert.equal(b2.source.repo, 'new/repo')
  assert.equal(b2.source.commit, 'deadbeefcafebabe')
  // 禁用上游：overrides 被抑制后，旧 sidecar 的残留归因也不能回退生效（评审 R1）
  buildIndex({
    roots: [userRoot, agentsRoot], home, sidecarPath: sidecar, outJson, outMd,
    attributionOverrides: new Map([['beta-skill', { repo: 'new/repo', ref: 'main', commit: 'deadbeefcafebabe' }]]),
    suppressAttribution: ['BETA-SKILL'],
  })
  const bSuppressed = JSON.parse(fs.readFileSync(outJson, 'utf8')).groups.flatMap(g => g.skills).find(x => x.name === 'beta-skill')
  assert.equal(bSuppressed.source, undefined, '被禁用上游的技能不应保留旧 sidecar 归因')
  // 排除项
  const doc3 = buildIndex({
    roots: [userRoot, agentsRoot], home, sidecarPath: sidecar, outJson, outMd,
    excludeNames: new Set(['gamma-skill']),
  })
  assert.equal(doc3.excluded, 1)
  assert.ok(!JSON.parse(fs.readFileSync(outJson, 'utf8')).groups.flatMap(g => g.skills).some(x => x.name === 'gamma-skill'))
  rebuild()
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed  (tmp=${tmp})`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed.length ? 1 : 0)
