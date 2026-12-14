// 归档 / 恢复 / 项目级提升 —— 全部带账本，可回滚
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { skillRoots, scanSkills } from './indexer.js'
import { atomicWriteFile, atomicWriteJson, withFileLock } from './store.js'

export const HOME = process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
export const LEDGER_DIR = path.join(HOME, '.dsh', 'skill-router')
export const LEDGER = path.join(LEDGER_DIR, 'ledger.json')

const FLAG_LINE = 'disable-model-invocation: true'
const FLAG_RE = /^disable-model-invocation:\s*true\s*$/m

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export function readLedger(ledgerPath = LEDGER) {
  try {
    const doc = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    if (Array.isArray(doc.entries)) return doc
  } catch { /* missing or corrupt: start fresh */ }
  return { version: 1, entries: [] }
}

export function writeLedger(doc, ledgerPath = LEDGER) {
  atomicWriteJson(ledgerPath, doc)
}

function parseNames(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[\s,，、]+/)
  return [...new Set(list.map(s => String(s).trim()).filter(Boolean))]
}

function findByFile(roots, file) {
  return scanSkills(roots).find(s => s.file === file) ?? null
}

/** 归档：给 SKILL.md 加一行 disable-model-invocation，并记账（记录改前 hash） */
export function archiveSkills(namesInput, options = {}) {
  const ledgerPath = options.ledgerPath ?? path.join(options.home ?? HOME, '.dsh', 'skill-router', 'ledger.json')
  return withFileLock(`${ledgerPath}.lock`, () => archiveSkillsUnlocked(namesInput, options))
}

function archiveSkillsUnlocked(namesInput, options = {}) {
  const roots = options.roots ?? skillRoots(options.home ?? HOME)
  const ledgerPath = options.ledgerPath ?? path.join(options.home ?? HOME, '.dsh', 'skill-router', 'ledger.json')
  const names = parseNames(namesInput)
  const ledger = readLedger(ledgerPath)
  const all = scanSkills(roots)
  const results = []

  for (const name of names) {
    const skill = all.find(s => s.name === name)
    if (!skill) { results.push({ name, ok: false, reason: 'not found in local skill roots (plugin-provided skills cannot be archived)' }); continue }
    if (skill.invalid) { results.push({ name, ok: false, reason: `invalid skill file: ${skill.invalid}` }); continue }
    if (skill.archived) { results.push({ name, ok: true, already: true, path: skill.file }); continue }
    let text
    try { text = fs.readFileSync(skill.file, 'utf8') } catch (error) {
      results.push({ name, ok: false, reason: `read failed: ${String(error)}` }); continue
    }
    const m = /^---\s*\r?\n/.exec(text)
    if (!m) { results.push({ name, ok: false, reason: 'missing frontmatter' }); continue }
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    const beforeSha = sha256(text)
    const next = text.slice(0, m[0].length) + FLAG_LINE + eol + text.slice(m[0].length)
    atomicWriteFile(skill.file, next)
    ledger.entries.push({
      id: crypto.randomUUID(), action: 'archive', name, path: skill.file,
      at: new Date().toISOString(), beforeSha256: beforeSha, afterSha256: sha256(next),
    })
    results.push({ name, ok: true, path: skill.file })
  }
  writeLedger(ledger, ledgerPath)
  return { ok: results.every(r => r.ok || r.already), results, ledger: ledgerPath }
}

/** 恢复：只有当文件「仅比归档前多这一行」时才回滚，否则拒绝（避免覆盖用户改动） */
export function restoreSkills(namesInput, options = {}) {
  const ledgerPath0 = options.ledgerPath ?? path.join(options.home ?? HOME, '.dsh', 'skill-router', 'ledger.json')
  return withFileLock(`${ledgerPath0}.lock`, () => restoreSkillsUnlocked(namesInput, options))
}

function restoreSkillsUnlocked(namesInput, options = {}) {
  const ledgerPath = options.ledgerPath ?? path.join(options.home ?? HOME, '.dsh', 'skill-router', 'ledger.json')
  const names = parseNames(namesInput)
  const ledger = readLedger(ledgerPath)
  const results = []

  for (const name of names) {
    const entry = [...ledger.entries].reverse().find(e => e.action === 'archive' && e.name === name && !e.restoredAt)
    if (!entry) { results.push({ name, ok: false, reason: 'no archive record in ledger' }); continue }
    let text
    try { text = fs.readFileSync(entry.path, 'utf8') } catch (error) {
      results.push({ name, ok: false, reason: `file missing or unreadable: ${String(error)}` }); continue
    }
    if (!FLAG_RE.test(text)) { results.push({ name, ok: false, reason: 'flag line not present; nothing to restore' }); continue }
    const reverted = text.replace(/^disable-model-invocation:\s*true\s*\r?\n/m, '')
    if (sha256(reverted) !== entry.beforeSha256) {
      results.push({ name, ok: false, reason: 'file changed since archive; refusing to overwrite (remove the flag line manually to restore)' })
      continue
    }
    atomicWriteFile(entry.path, reverted)
    entry.restoredAt = new Date().toISOString()
    results.push({ name, ok: true, path: entry.path })
  }
  writeLedger(ledger, ledgerPath)
  return { ok: results.every(r => r.ok), results, ledger: ledgerPath }
}

function dirStats(dir) {
  let files = 0, bytes = 0
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) { files++; bytes += fs.statSync(p).size }
    }
  }
  walk(dir)
  return { files, bytes }
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name)
    const dst = path.join(to, e.name)
    if (e.isDirectory()) copyDir(src, dst)
    else if (e.isFile()) fs.copyFileSync(src, dst)
  }
}

/** 项目级提升：把索引技能复制到 <projectRoot>/.dsh/skills/<name>，只在该项目可见 */
export function promoteSkill(name, options = {}) {
  const projectRoot = options.projectRoot
  if (!projectRoot) return { ok: false, reason: 'project root is required' }
  const roots = options.roots ?? skillRoots(options.home ?? HOME)
  const maxFiles = options.maxFiles ?? 2000
  const maxBytes = options.maxBytes ?? 50 * 1024 * 1024
  const ledgerPath = options.ledgerPath ?? path.join(options.home ?? HOME, '.dsh', 'skill-router', 'ledger.json')

  const skill = scanSkills(roots).find(s => s.name === name)
  if (!skill) return { ok: false, reason: 'skill not found in local skill roots' }
  if (skill.invalid) return { ok: false, reason: `invalid skill file: ${skill.invalid}` }

  const srcDir = path.dirname(skill.file)
  const dest = path.join(projectRoot, '.dsh', 'skills', name)
  if (fs.existsSync(dest)) return { ok: false, reason: `destination already exists: ${dest}` }

  const { files, bytes } = dirStats(srcDir)
  if (files > maxFiles) return { ok: false, reason: `skill has ${files} files (limit ${maxFiles}); refusing to promote` }
  if (bytes > maxBytes) return { ok: false, reason: `skill is ${bytes} bytes (limit ${maxBytes}); refusing to promote` }

  copyDir(srcDir, dest)
  const ledger = readLedger(ledgerPath)
  ledger.entries.push({
    id: crypto.randomUUID(), action: 'promote', name, from: srcDir, dest,
    at: new Date().toISOString(), files, bytes,
  })
  writeLedger(ledger, ledgerPath)
  return { ok: true, name, from: srcDir, dest, files, bytes }
}

/** 撤销一次项目级提升（只删我们自己复制过去的那份） */export function demoteSkill(name, options = {}) {
  const projectRoot = options.projectRoot
  if (!projectRoot) return { ok: false, reason: 'project root is required' }
  const ledgerPath = options.ledgerPath ?? path.join(options.home ?? HOME, '.dsh', 'skill-router', 'ledger.json')
  const dest = path.join(projectRoot, '.dsh', 'skills', name)
  const ledger = readLedger(ledgerPath)
  const entry = [...ledger.entries].reverse().find(e => e.action === 'promote' && e.name === name && e.dest === dest && !e.removedAt)
  if (!entry) return { ok: false, reason: 'no promote record for this project' }
  if (!fs.existsSync(dest)) return { ok: false, reason: 'promoted copy already gone' }
  fs.rmSync(dest, { recursive: true, force: true })
  entry.removedAt = new Date().toISOString()
  writeLedger(ledger, ledgerPath)
  return { ok: true, name, removed: dest }
}

/**
 * 把外部脚本（archive-longtail.mjs 之类）生成的 manifest 回填进账本。
 * 只写账本、不动任何 SKILL.md：beforeSha256 用「当前内容去掉 flag 行」反推，
 * 因此 restore 时仍然只删那一行、保留用户后续编辑。
 * 用途：让外部批量归档过的技能也能用 restore_skills 精确回滚。
 */
export function backfillFromManifest(manifestPath, options = {}) {
  const home = options.home ?? HOME
  const ledgerPath = options.ledgerPath ?? path.join(home, '.dsh', 'skill-router', 'ledger.json')
  const ROOT_OF = {
    'user-dsh': path.join(home, '.dsh', 'skills'),
    'user-agents': path.join(home, '.agents', 'skills'),
    project: path.join(home, '.dsh', 'skills'),
  }
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch (error) {
    return { ok: false, reason: `cannot read manifest: ${String(error)}` }
  }
  const records = manifest.entries ?? manifest.archive ?? []
  const ledger = readLedger(ledgerPath)
  const known = new Set(ledger.entries.filter(e => e.action === 'archive').map(e => e.name))
  let added = 0, already = 0, missing = 0, noFlag = 0

  for (const rec of records) {
    if (!rec?.name) continue
    if (known.has(rec.name)) { already++; continue }
    const base = ROOT_OF[rec.root] ?? null
    const file = base && rec.rel ? path.join(base, rec.rel) : null
    let text = null
    if (file) { try { text = fs.readFileSync(file, 'utf8') } catch { text = null } }
    if (text === null) { missing++; continue }
    if (!FLAG_RE.test(text)) { noFlag++; continue }
    const reverted = text.replace(/^disable-model-invocation:\s*true\s*\r?\n/m, '')
    ledger.entries.push({
      id: crypto.randomUUID(), action: 'archive', name: rec.name, path: file,
      at: new Date().toISOString(), beforeSha256: sha256(reverted), reconstructed: true,
    })
    known.add(rec.name)
    added++
  }
  writeLedger(ledger, ledgerPath)
  return { ok: true, added, already, missing, noFlag, total: ledger.entries.length, ledger: ledgerPath }
}
