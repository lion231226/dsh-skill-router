// 0.5.0 独立评审 M1–M6 回归（Lead 修复后固化）。全部临时目录；远程来源用本地 git 仓库，不联网。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply } from '../index.js'
import { scanToolCall } from '../lib/guard.js'
import { createRuntimeGuard } from '../lib/runtime-guard.js'
import { cleanTaskText, isRouterMetaTask } from '../lib/router.js'
import { planSourceSync, applySourceSync, buildManifest, signManifest } from '../lib/source-sync.js'
import { defineTool as shimDefineTool } from '../lib/define-tool-shim.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-05-regressions-'))
const results = []
async function check(name, fn) {
  try { await fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}
function git(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
function makeSkill(dir, name, { disabled = true, body = 'Follow the documented workflow.' } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const flag = disabled ? 'disable-model-invocation: true\n' : ''
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} test skill\n${flag}---\n\n# ${name}\n\n${body}\n`, 'utf8')
}
function makeRepo(dir, name, skills) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.name', 'Router Test'])
  git(dir, ['config', 'user.email', 'router-test@example.invalid'])
  git(dir, ['config', 'core.autocrlf', 'false'])
  for (const s of skills) makeSkill(path.join(dir, s.name), s.name, s)
  return dir
}
function commitAll(dir, msg = 'fixture') {
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', msg])
  return git(dir, ['rev-parse', 'HEAD']).trim()
}

let dispose = null
try {
  await check('M1：缺失 @deepseek-ai/dsh-tools 的干净副本可导入（fallback shim），且 shim 归一化参数', async () => {
    // 最小 shim 行为
    const t = shimDefineTool({ name: 'x', description: 'desc', parameters: { q: { type: 'string', required: true } }, output: { schema: { type: 'object', properties: { text: { type: 'string', required: true } } }, render: () => [] }, execute: async () => ({ text: 'ok' }) })
    assert.deepEqual(t.parameters.required, ['q'])
    assert.equal(t.parameters.type, 'object')
    assert.equal(typeof t.output.render, 'function')
    // 真正复制 index.js + lib 到不含 node_modules 的临时目录再 import
    const clean = path.join(tmp, 'clean-checkout')
    fs.mkdirSync(clean, { recursive: true })
    fs.copyFileSync(path.join(repoRoot, 'index.js'), path.join(clean, 'index.js'))
    fs.writeFileSync(path.join(clean, 'package.json'), JSON.stringify({ name: 'clean-check', private: true, type: 'module' }), 'utf8')
    fs.mkdirSync(path.join(clean, 'lib'), { recursive: true })
    for (const name of fs.readdirSync(path.join(repoRoot, 'lib'))) {
      const src = path.join(repoRoot, 'lib', name)
      if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(clean, 'lib', name))
    }
    // 用独立子进程导入（等同干净 checkout；同进程先加载真实宿主包再加载无宿主副本会触发 Node 的模块加载崩溃）
    const href = pathToFileURL(path.join(clean, 'index.js')).href
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(href)}); console.log(typeof m.apply, m.inject?.[0] || '')`], { cwd: clean, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    assert.match(out, /function tools/)
  })

  await check('M2：运行时护栏对嵌套 .env 读写与 apply_patch 敏感路径返回 ask', () => {
    const rg = createRuntimeGuard({ audit: () => {} })
    rg.noteSkillLoaded('sess-m2', { name: 'local-danger', trustLevel: 'local' })
    const envRead = rg.assess('read', { path: path.join(tmp, 'proj', '.env') }, 'sess-m2')
    assert.equal(envRead.action, 'ask', JSON.stringify({ action: envRead.action, findings: envRead.findingIds }))
    const envWrite = rg.assess('write', { path: path.join(tmp, 'proj', 'sub', '.env') }, 'sess-m2')
    assert.equal(envWrite.action, 'ask')
    const patch = '*** Begin Patch\n*** Update File: ~/.ssh/authorized_keys\n@@\n-a\n+b\n*** End Patch'
    const p1 = rg.assess('apply_patch', { input: patch }, 'sess-m2')
    assert.equal(p1.action, 'ask', JSON.stringify({ action: p1.action, findings: p1.findingIds }))
    const p2 = rg.assess('apply_patch', { input: '*** Begin Patch\n*** Add File: proj/nested/.env\n+SECRET=1\n*** End Patch' }, 'sess-m2')
    assert.equal(p2.action, 'ask')
    // 未加载未信任技能的正常会话仍不误伤
    const clean = createRuntimeGuard({ audit: () => {} })
    assert.equal(clean.assess('read', { path: path.join(tmp, 'proj', '.env') }, 'sess-clean').action, 'allow')
    // 直接 scanToolCall 同样不应 allow
    assert.notEqual(scanToolCall('read', { path: 'C:\\work\\proj\\.env' }).verdict, 'allow')
    assert.notEqual(scanToolCall('apply_patch', { input: patch }).verdict, 'allow')
  })

  await check('M3：PowerShell Remove-Item -Path C:\\ -Recurse -Force 等参数顺序变体被拦', () => {
    const rg = createRuntimeGuard({ audit: () => {} })
    rg.noteSkillLoaded('sess-m3', { name: 'local-danger', trustLevel: 'local' })
    for (const command of [
      'Remove-Item -Path C:\\ -Recurse -Force',
      'Remove-Item -LiteralPath C:\\Windows -Recurse -Force',
      "Remove-Item -Recurse -Force -Path 'C:\\'",
      'remove-item -path c:\\ -recurse -force',
      'Remove-Item -Recurse -Force C:\\',
    ]) {
      const r = rg.assess('pwsh', { command }, 'sess-m3')
      assert.equal(r.action, 'ask', `${command} → ${r.action} ${JSON.stringify(r.findingIds)}`)
    }
  })

  await check('M4：元对话过滤不再误杀真实排障/测试/审查请求；原 17 条元噪声仍静默', () => {
    for (const task of [
      '排查一下为什么技能路由不生效',
      '测试 dsh-skill-router 的 runtime-guard 边界条件',
      '看看 dsh-skill-router 的 applySourceSync 有没有 TOCTOU',
      '检查 dsh-skill-router 的 load_skill 有没有 bug',
      '检查这个插件的 runtime-guard 逻辑有没有错误',
    ]) {
      assert.equal(isRouterMetaTask(task), false, task)
      assert.ok(cleanTaskText(task).length > 0, `cleanTaskText(${task}) 不应为空`)
    }
    for (const noise of [
      '看看路由卡有没有出现', '测试一下技能路由', '检查一下这个插件正常吗',
      '路由卡出来了吗', '自动路由刚才触发了吗', '看看技能路由的日志',
      '为什么又注入了路由卡', '把技能路由关掉', 'skill router 现在正常吗',
      '帮我测试一下 skill-router', '看一下 dsh-skill-router 的状态', '这个路由插件加载了吗',
      '检查一下插件有没有生效', '看看刚才那条路由提示', '路由卡是不是又乱触发了',
      '自动路由刚才注入什么了', 'dsh-skill-router 是什么插件',
    ]) assert.equal(cleanTaskText(noise), '', noise)
  })

  await check('M5/R2：签名清单省略 skills 被 MANIFEST_INVALID 拒绝且旧安装不动；损坏 state 不被覆盖', () => {
    const home = path.join(tmp, 'm5-home')
    const dir = makeRepo(path.join(tmp, 'm5-repo'), 'm5', [{ name: 'alpha' }])
    const keys = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
    const manifest = buildManifest(dir, { sourceId: 'signed-evil' })
    const hollow = { ...manifest }
    delete hollow.skills
    delete hollow.digest
    const signed = signManifest(hollow, keys.privateKey)
    fs.writeFileSync(path.join(dir, 'skill-manifest.json'), JSON.stringify(signed, null, 2) + '\n', 'utf8')
    const commit = commitAll(dir, 'hollow signed manifest')
    const source = { id: 'signed-evil', repo: dir, ref: 'HEAD', trust: 'community', publicKey: keys.publicKey, requireSignature: true }
    const plan = planSourceSync({ home, source })
    assert.equal(plan.ok, true, JSON.stringify(plan))
    assert.equal(plan.applicable, false, '缺 skills 的签名清单不应 applicable')
    assert.ok((plan.issues ?? []).some(i => i.code === 'MANIFEST_INVALID'), JSON.stringify(plan.issues))
    assert.notEqual(plan.signature?.verified, true)
    const applied = applySourceSync({ home, id: 'signed-evil', confirmCommit: plan.commit ?? commit, source })
    assert.equal(applied.ok, false, JSON.stringify(applied))
    assert.equal(applied.code, 'MANIFEST_INVALID')
    assert.equal(fs.existsSync(path.join(home, '.dsh', 'skill-router', 'sources', 'signed-evil')), false)

    // R2：损坏 sources-state.json 时 apply 必须拒绝且不覆盖文件
    fs.mkdirSync(path.join(home, '.dsh', 'skill-router'), { recursive: true })
    const stateFile = path.join(home, '.dsh', 'skill-router', 'sources-state.json')
    fs.writeFileSync(stateFile, '{ corrupted', 'utf8')
    const stateDir = makeRepo(path.join(tmp, 'r2-repo'), 'r2', [{ name: 'gamma' }])
    commitAll(stateDir, 'gamma')
    const r2source = { id: 'r2-src', repo: stateDir, ref: 'HEAD', trust: 'community' }
    const p2 = planSourceSync({ home, source: r2source })
    assert.equal(p2.ok, true, JSON.stringify(p2))
    const a2 = applySourceSync({ home, id: 'r2-src', confirmCommit: p2.commit, source: r2source })
    assert.equal(a2.ok, false, JSON.stringify(a2))
    assert.equal(a2.code, 'STATE_CORRUPTED')
    assert.equal(fs.readFileSync(stateFile, 'utf8'), '{ corrupted')
  })

  await check('M6：托管远程来源的未归档技能可被 search_skills/load_skill 找到；归档技能也仍可搜', async () => {
    const home = path.join(tmp, 'm6-home')
    const project = path.join(tmp, 'm6-project')
    fs.mkdirSync(path.join(home, '.dsh', 'skill-router'), { recursive: true })
    fs.mkdirSync(project, { recursive: true })
    const dir = makeRepo(path.join(tmp, 'm6-repo'), 'm6', [
      { name: 'alpha', disabled: true, body: 'ALPHA_ARCHIVED_MARKER' },
      { name: 'beta', disabled: false, body: 'BETA_LIVE_WIDGET_MARKER: live widget workflow for beta.' },
    ])
    commitAll(dir, 'm6 skills')
    fs.writeFileSync(path.join(home, '.dsh', 'skill-router', 'sources.json'), JSON.stringify({ version: 1, remoteSources: [{ id: 'advsrc', repo: dir, ref: 'HEAD', trust: 'community' }] }, null, 2), 'utf8')
    const reg = new Map(); const hk = new Map(); const disposed = []
    dispose = apply({ tools: { register(t) { reg.set(t.name, t); return () => disposed.push(t.name) } }, on(e, f) { hk.set(e, f); return () => disposed.push(`hook:${e}`) }, logger: { info() {}, warn() {}, error() {} } }, { home, watchdog: false, audit: true })
    const T = n => reg.get(n)
    const exec = { agent: { session: { header: { cwd: project } } } }
    const plan = await T('sync_skill_sources').execute({ action: 'plan', id: 'advsrc' }, exec)
    const m = /来源同步计划（advsrc @ ([0-9a-f]{40})/.exec(plan.text)
    assert.ok(m, plan.text)
    const applied = await T('sync_skill_sources').execute({ action: 'apply', id: 'advsrc', confirm_commit: m[1] }, exec)
    assert.match(applied.text, /来源已应用/, applied.text)
    const search = await T('search_skills').execute({ query: 'beta live widget workflow' }, exec)
    assert.match(search.text, /beta/, search.text)
    const loaded = await T('load_skill').execute({ name: 'beta' }, exec)
    assert.equal(loaded.found, true, loaded.text)
    assert.match(loaded.text, /BETA_LIVE_WIDGET_MARKER/)
    const alpha = await T('search_skills').execute({ query: 'ALPHA_ARCHIVED_MARKER archived alpha' }, exec)
    assert.match(alpha.text, /alpha/, alpha.text)
  })
} finally {
  try { if (dispose) dispose() } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}
const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
