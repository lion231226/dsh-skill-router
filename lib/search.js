// 技能索引的检索与加载核心（纯函数，无外部依赖，可单测）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = os.homedir()
export const DEFAULT_INDEX_JSON = path.join(HOME, '.dsh', 'skills-INDEX.json')
export const DEFAULT_INDEX_MD = path.join(HOME, '.dsh', 'skills-INDEX.md')

/** 本地技能根（越靠前优先级越高，与 DSH 的 user > project 约定一致） */
export function skillRoots() {
  const roots = [
    path.join(HOME, '.dsh', 'skills'),
    path.join(HOME, '.agents', 'skills'),
  ]
  if (process.env.DSH_PROJECT_ROOT) roots.unshift(path.join(process.env.DSH_PROJECT_ROOT, '.dsh', 'skills'))
  return roots
}

function safeRead(p) {
  try { return fs.readFileSync(p, 'utf8') } catch { return null }
}

/** 解析 markdown 索引（JSON 缺失时的兜底） */
export function parseMarkdownIndex(text) {
  const entries = []
  let family = ''
  for (const line of text.split(/\r?\n/)) {
    const h = /^###\s+(.+?)(?:（\d+）)?\s*$/.exec(line)
    if (h) { family = h[1].trim(); continue }
    const m = /^-\s+`([^`]+)`\s+—\s*(.*)$/.exec(line)
    if (m) { entries.push({ name: m[1], desc: m[2].trim(), family, path: '' }); continue }
    const p = /^\s+路径:\s*`([^`]+)`\s*$/.exec(line)
    if (p && entries.length) entries[entries.length - 1].path = p[1]
  }
  return entries
}

/** 载入索引：优先 JSON，其次 Markdown。返回 { entries, source, mtime } */
export function loadIndex(opts = {}) {
  const jsonPath = opts.indexJson ?? DEFAULT_INDEX_JSON
  const raw = safeRead(jsonPath)
  if (raw) {
    try {
      const doc = JSON.parse(raw)
      const entries = []
      for (const g of doc.groups ?? []) {
        for (const s of g.skills ?? []) {
          entries.push({
            name: s.name, desc: s.desc ?? '', path: s.path ?? '', family: g.title ?? '',
            archived: s.archived !== false, source: s.source ?? null,
          })
        }
      }
      if (entries.length) return { entries, source: jsonPath, mtime: fs.statSync(jsonPath).mtimeMs }
    } catch { /* fall through to markdown */ }
  }
  const mdPath = opts.indexMd ?? DEFAULT_INDEX_MD
  const md = safeRead(mdPath)
  if (md) return { entries: parseMarkdownIndex(md), source: mdPath, mtime: fs.statSync(mdPath).mtimeMs }
  return { entries: [], source: null, mtime: 0 }
}

function tokenize(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s|,，、;；]+/)
    .map(s => s.trim())
    .filter(Boolean)
}

const flat = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')

/**
 * 中↔英别名：技能名几乎都是英文，而用户/模型常用中文提问。
 * 键为中文，值为英文同义词（检索时双向展开）。
 */
export const ALIASES = {
  幻灯片: ['ppt', 'slide', 'deck'], 演示: ['ppt', 'slide', 'deck'], 网页ppt: ['ppt', 'slide', 'deck'],
  滚动: ['scroll'], 视差: ['parallax'], 动画: ['animation', 'motion'], 动效: ['motion', 'animation'],
  定价: ['pricing', 'price'], 报价: ['pricing', 'quote'], 提案: ['proposal'],
  表格: ['xlsx', 'sheet', 'spreadsheet'], 电子表格: ['xlsx', 'sheet'], 数据: ['data'],
  文档: ['docx', 'doc'], 报告: ['report'], 财报: ['finance', 'financial', 'report'],
  图片: ['image', 'imagegen', 'imagen'], 生图: ['image', 'generate'], 配图: ['image'],
  视频: ['video'], 剪辑: ['clip', 'video'], 配音: ['tts', 'speech', 'voice'], 语音: ['speech', 'tts'],
  音乐: ['music', 'audio'], 音频: ['audio'], 封面: ['cover'], 卡片: ['card'], 海报: ['poster'],
  营销: ['marketing', 'growth'], 增长: ['growth'], 广告: ['ads', 'ad'], 文案: ['copywriting', 'copy'],
  调研: ['research'], 研究: ['research'], 发布: ['publish', 'upload'], 投稿: ['upload', 'publish'],
  设计: ['design'], 设计系统: ['design', 'system'], 前端: ['frontend', 'web'], 线框: ['wireframe'],
  原型: ['prototype'], 图表: ['chart', 'visualization'], 可视化: ['visualization', 'chart'],
  合同: ['contract', 'legal'], 法务: ['legal'], 简历: ['resume'], 邮件: ['email'],
  社交: ['social'], 飞书: ['bitable', 'feishu'], 小红书: ['xiaohongshu', 'rednote'],
  抖音: ['douyin'], 视频号: ['channels', 'tencent'], 公众号: ['wechat'],
  品牌: ['brand'], 字体: ['font', 'type'], 配色: ['color', 'palette'], 主题: ['theme'],
}

/** 把一个 token 展开成「自身 + 别名」 */
export function expandToken(token) {
  const t = String(token ?? '').toLowerCase().trim()
  if (!t) return []
  const out = new Set([t])
  for (const [zh, ens] of Object.entries(ALIASES)) {
    if (t.includes(zh) || zh.includes(t)) for (const en of ens) out.add(en)
  }
  return [...out]
}

/** 打分：名字命中权重最高，其次描述、族名；整串精确名额外加成 */
export function scoreEntry(entry, terms, rawQuery) {
  const name = (entry.name ?? '').toLowerCase()
  const desc = (entry.desc ?? '').toLowerCase()
  const fam = (entry.family ?? '').toLowerCase()
  const nameFlat = flat(name)
  const descFlat = flat(desc)
  const raw = String(rawQuery ?? '').toLowerCase().trim()
  let s = 0
  if (raw && name === raw) s += 100

  for (const t of terms) {
    const variants = expandToken(t)
    let nameHit = false, descHit = false, famHit = false
    for (const v of variants) {
      const vFlat = flat(v)
      if (name.includes(v) || (vFlat.length >= 2 && nameFlat.includes(vFlat))) nameHit = true
      else if (desc.includes(v) || (vFlat.length >= 2 && descFlat.includes(vFlat))) descHit = true
      else if (fam.includes(v)) famHit = true
    }
    // 每个 query token 最多计一次分，避免多别名把分数吹高
    if (nameHit) s += 20
    else if (descHit) s += 4
    else if (famHit) s += 2
  }

  if (raw.length > 1) {
    const rawFlat = flat(raw)
    if (desc.includes(raw) || (rawFlat.length >= 2 && descFlat.includes(rawFlat))) s += 3
  }
  return s
}

/** 检索：返回按分数排序的 top-N（分数为 0 的不返回） */
export function searchEntries(entries, query, limit = 8) {
  const terms = tokenize(query)
  const raw = String(query ?? '')
  const scored = []
  for (const e of entries) {
    const s = scoreEntry(e, terms, raw)
    if (s > 0) scored.push({ ...e, score: s })
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return scored.slice(0, Math.max(1, Math.min(Number(limit) || 8, 50)))
}

function stripFrontmatter(text) {
  const m = /^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/.exec(text)
  return m ? text.slice(m[0].length) : text
}

/** 按名字定位 SKILL.md：先查索引，再扫本地根 */
export function resolveSkillFile(name, entries = []) {
  const target = String(name ?? '').trim().toLowerCase()
  if (!target) return null
  const hit = entries.find(e => (e.name ?? '').toLowerCase() === target && e.path)
  if (hit && safeRead(hit.path) !== null) return hit.path
  for (const root of skillRoots()) {
    const p = path.join(root, String(name).trim(), 'SKILL.md')
    if (safeRead(p) !== null) return p
  }
  return null
}

/** 读取技能正文（去 frontmatter、限长）。返回 { found, path, text, truncated, chars } */
export function loadSkillBody(name, opts = {}) {
  const entries = opts.entries ?? loadIndex().entries
  const maxChars = Math.max(2000, Math.min(Number(opts.maxChars) || 40000, 200000))
  const file = resolveSkillFile(name, entries)
  if (!file) {
    const near = searchEntries(entries, name, 5).map(e => e.name)
    return {
      found: false, path: null, chars: 0, truncated: false,
      text: near.length
        ? `技能 "${name}" 不在索引里，也不在本地技能根中。相近的有：${near.join('、')}`
        : `技能 "${name}" 不在索引里，也不在本地技能根中；索引里有 ${entries.length} 条，可用 search_skills 检索。`,
    }
  }
  const raw = safeRead(file) ?? ''
  const body = stripFrontmatter(raw).trim()
  const truncated = body.length > maxChars
  return {
    found: true,
    path: file,
    chars: body.length,
    truncated,
    text: truncated ? `${body.slice(0, maxChars)}\n\n…（正文 ${body.length} 字符，已截断到 ${maxChars}）` : body,
  }
}

/** 索引概况，用于工具自检 */
export function indexStats(opts = {}) {
  const { entries, source, mtime } = loadIndex(opts)
  return {
    skills: entries.length,
    source,
    updatedAt: mtime ? new Date(mtime).toISOString() : null,
    families: [...new Set(entries.map(e => e.family).filter(Boolean))].length,
  }
}
