// 技能目录指纹（0.4.0）：覆盖整个技能目录，而不仅仅是 SKILL.md。
//
// 背景：静态扫描可能命中兄弟脚本（scripts/helper.ps1 等），若缓存/漂移/加载校验只看 SKILL.md，
// 改动脚本不会触发重新扫描，也不会被加载前完整性校验发现（独立评审 M3）。
// 这里用确定性哈希覆盖：相对路径 + 文件大小 + mtime（以及符号链接目标）。SKILL.md 的内容哈希另有
// sha256 字段逐字节校验；目录指纹负责在 O(文件数) 的 stat 成本内发现兄弟脚本/资源被增删改，
// 避免对近 2 万个文件、上百 MB 资产每 30 秒重复读内容（性能考虑）。
// - 不跟随符号链接；不可读根目录返回 ok:false。
// - 返回 {ok, dirSha256, fileCount, textFiles, totalBytes, error?}；不返回文件清单以节省内存。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// 仅跳过内容哈希（仍把相对路径+大小纳入指纹，资产被替换成不同大小可检测；扫描器本身也不把这类当文本读）。
const MAX_FILES = 6000

function relKey(dir, abs) {
  return path.relative(dir, abs).replace(/\\/g, '/')
}

/**
 * 计算技能目录指纹（同步、只读）。
 * @param {string} dir
 * @param {{maxFiles?:number}} [opts]
 */
export function fingerprintSkillDir(dir, opts = {}) {
  const root = path.resolve(String(dir ?? ''))
  const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : MAX_FILES
  let stats
  try { stats = fs.statSync(root) } catch (error) { return { ok: false, dirSha256: null, fileCount: 0, textFiles: 0, totalBytes: 0, error: `missing:${error?.code ?? error}` } }
  if (!stats.isDirectory()) return { ok: false, dirSha256: null, fileCount: 0, textFiles: 0, totalBytes: 0, error: 'not-directory' }
  const files = []
  let truncated = false
  const walk = (absDir, relDir) => {
    if (truncated) return
    let entries
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= maxFiles) { truncated = true; return }
      const abs = path.join(absDir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        // 符号链接不跟随，但把链接名/目标写进指纹（防链接被换成指向外部的脚本）。
        let target = ''
        try { target = fs.readlinkSync(abs) } catch { target = '' }
        files.push({ rel, kind: 'symlink', target })
        continue
      }
      if (entry.isDirectory()) { walk(abs, rel); continue }
      if (!entry.isFile()) continue
      let st
      try { st = fs.statSync(abs) } catch { continue }
      files.push({ rel, kind: 'file', abs, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  walk(root, '')
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const h = crypto.createHash('sha256')
  let textFiles = 0
  let totalBytes = 0
  for (const f of files) {
    if (f.kind === 'symlink') {
      h.update(`L\0${f.rel}\0${f.target}\n`)
      continue
    }
    textFiles++
    totalBytes += f.size
    h.update(`F\0${f.rel}\0${f.size}\0${Math.round(f.mtimeMs * 1000)}\n`)
  }
  h.update(`COUNT\0${files.length}\0${textFiles}\0${truncated ? '1' : '0'}\n`)
  return { ok: true, dirSha256: h.digest('hex'), fileCount: files.length, textFiles, totalBytes, truncated }
}
