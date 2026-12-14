// 索引重建：扫本地技能根 → 分类 → 归因来源 → 写 skills-INDEX.json / .md
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { atomicWriteFile } from './store.js'
import { fingerprintSkillDir } from './fingerprint.js'

export const HOME = process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
export const DSH_HOME = path.join(HOME, '.dsh')
export const INDEX_JSON = path.join(DSH_HOME, 'skills-INDEX.json')
export const INDEX_MD = path.join(DSH_HOME, 'skills-INDEX.md')
export const HUB_SIDECAR = path.join(DSH_HOME, 'dsh-skill-hub.json')

/** 本地技能根：项目级优先，其次用户级 */
export function skillRoots(home = HOME) {
  const roots = [
    { id: 'user-dsh', dir: path.join(home, '.dsh', 'skills') },
    { id: 'user-agents', dir: path.join(home, '.agents', 'skills') },
  ]
  return roots
}

function readDescription(fm) {
  const lines = fm.split(/\r?\n/)
  const i = lines.findIndex(l => /^description:\s*/.test(l))
  if (i === -1) return ''
  const head = lines[i].replace(/^description:\s*/, '')
  if (/^[|>]/.test(head)) {
    const block = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (/^\s+\S/.test(line) || line.trim() === '') block.push(line.trim())
      else break
    }
    return block.join(' ').replace(/\s+/g, ' ').trim()
  }
  return head.replace(/\s+/g, ' ').trim()
}

export function parseSkillFrontmatter(text) {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return { ok: false, error: 'missing frontmatter' }
  const fm = m[1]
  const name = (/^name:\s*(.+)$/m.exec(fm)?.[1] ?? '').trim().replace(/^["']|["']$/g, '')
  if (!name) return { ok: false, error: 'missing name' }
  const description = readDescription(fm)
  if (!description) return { ok: false, error: 'missing description' }
  const disabled = /^disable-model-invocation:\s*true\s*$/m.test(fm)
  return { ok: true, name, description, disabled }
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

/** 正文二级到四级标题：技能正文里的能力关键词（“Root cause procedure”“Deep modules”…），参与检索。 */
export function extractHeadings(text) {
  const out = []
  let inFence = false
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue }
    if (inFence) continue
    const m = /^#{2,4}\s+(.+?)\s*$/.exec(raw)
    if (!m) continue
    const h = m[1].replace(/[`*_~]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim()
    if (h && h.length <= 120) out.push(h)
    if (out.length >= 32) break
  }
  return [...new Set(out)]
}

/** 正文摘录（去掉 frontmatter、代码块与 Markdown 装饰），供搜索时区分同主题技能。 */
export function extractExcerpt(text, maxChars = 1600) {
  let body = String(text ?? '').replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '')
  body = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:>|[-*+]|\d+\.)\s+/gm, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, ' ')
    .replace(/[*_~|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return body.slice(0, maxChars)
}

const FAMILIES = [
  ['幻灯片 / PPT / Deck', /^(html-ppt|html-deck|html-ppt-|ppt-|pptx|deck-|slides|frontend-slides|simple-deck|replit-deck|ib-pitch|kami-deck|open-design-landing-deck|digits-fintech|swiss-creative|field-notes|editorial-burgundy)/],
  ['网页 / 前端 / 设计系统', /^(web-prototype|web-dev|web-artisan|web-clone|web-design|frontend|design-|saas-landing|waitlist-page|pricing-page|faq-page|docs-page|blog-post|dashboard|personalized|data-report|html-report|release-notes|magazine-poster|article-magazine|poster-hero|digital-eguide|gamified-app|login-flow|dating-web|mobile-|wireframe|social-carousel|tweaks|theme-factory|wpds|shadcn|ui-|impeccable|minimalist-ui|industrial|high-end|swiftui|threejs|shader|webgl|worker-visualizer|archify)/],
  ['图片 / 视频 / 音频生成', /^(fal-|image-|imagegen|imagen|nano-banana|sora|speech|audio-|gif-|slack-gif|video-|hyperframes|remotion-|sprite-|motion-frames|frame-|vfx-|pixelbin|replicate|venice|byted-|ark-|infographics|scientific-schematics|generate-image|ecommerce-image)/],
  ['营销 / 增长 / 销售', /^(ab-test|analytics-tracking|ad-creative|copywriting|email-|form-cro|page-cro|popup-cro|signup-|onboarding-cro|paywall|pricing-strategy|programmatic-seo|schema-markup|seo-audit|competitor-|launch-strategy|marketing-|paid-ads|referral-|social-content|free-tool|lead-research|sales|client-proposal|proposal-|rfp-|consulting|mckinsey|strategy-overture|dcf-|financial-|finance-|analyzing-financial|business-analytics|contract-|legal-|services-agreement|resume-|survey-|wechat-|xiaohongshu-|skillhub-daily|super-brain|internal-comms|document-|doc-coauthoring|humanize|humanizer|khazix)/],
  ['内容 / 文档 / 办公', /^(docx|pdf|pptx|xlsx|markitdown|liteparse|office|univer|minimax-|officecli|doc-|dsh-|research|arxiv|paper-digest|database-lookup|data-analysis|data-scientist|matplotlib|seaborn|plotly|networkx|statsmodels|scikit|shap|umap|pymc|simpy|timesfm|aeon|statistical|scientific|exploratory|polars|dask|vaex|sympy|nltk)/],
  ['工程 / 开发 / 集成', /^(mcp-builder|mcporter|github|git-|setup-|tdd|test-driven|migrate-|scaffold|cordis-|trae-|code-review|review-|pr-|gh-|supabase|cloudflare|vercel|edgeone|linear|asana|notion|trello|slack|zoom|teams|google|dropbox|airtable|mirror|write-a|smart|file-organizer|invoice-organizer|build-a|cli-anything|open-notebook|oracle|skill-creator|skillhub)/],
]

export function classifyFamily(name) {
  for (const [title, re] of FAMILIES) if (re.test(name)) return title
  return '其他'
}

/** 从 dsh-skill-hub 的残留 sidecar 归因 repo/commit（技能名 → 来源） */
export function loadSourceAttribution(sidecarPath = HUB_SIDECAR) {
  const map = new Map()
  const used = []
  let raw
  try { raw = fs.readFileSync(sidecarPath, 'utf8') } catch { return { map, used } }
  let doc
  try { doc = JSON.parse(raw) } catch { return { map, used } }
  for (const s of doc.sources ?? []) {
    if (!s?.repo) continue
    const info = { repo: s.repo, ref: s.ref ?? null, commit: s.commitSha ?? null }
    let n = 0
    for (const name of s.skills ?? []) {
      if (!map.has(name)) { map.set(name, info); n++ }
    }
    used.push({ repo: s.repo, ref: s.ref ?? null, commit: s.commitSha ?? null, skills: (s.skills ?? []).length, matched: n })
  }
  return { map, used }
}

/** 扫描根下一层目录（与 DSH 的发现规则一致），返回全部技能 */
export function scanSkills(roots = skillRoots()) {
  const out = []
  for (const root of roots) {
    let entries
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const file = path.join(root.dir, e.name, 'SKILL.md')
      let text
      try { text = fs.readFileSync(file, 'utf8') } catch { continue }
      let stat = null
      try { stat = fs.statSync(file) } catch { /* keep null */ }
      const dirFp = fingerprintSkillDir(path.dirname(file))
      const fm = parseSkillFrontmatter(text)
      if (!fm.ok) { out.push({ name: e.name, root: root.id, file, invalid: fm.error }); continue }
      out.push({
        name: fm.name, desc: fm.description, file, root: root.id,
        archived: fm.disabled, family: classifyFamily(fm.name), invalid: null,
        headings: extractHeadings(text), excerpt: extractExcerpt(text),
        sha256: sha256Text(text), mtimeMs: stat ? Math.round(stat.mtimeMs) : null, size: stat ? stat.size : null,
        dirSha256: dirFp.dirSha256, dirFileCount: dirFp.fileCount,
      })
    }
  }
  return out
}

function mdEscape(s) { return s.replace(/`/g, '\\`') }

/** 重建索引：默认只收「已归档（模型不可见）」的技能，并写入来源 */
export function buildIndex(options = {}) {
  const roots = options.roots ?? skillRoots(options.home ?? HOME)
  const onlyArchived = options.onlyArchived !== false
  const outJson = options.outJson ?? INDEX_JSON
  const outMd = options.outMd ?? INDEX_MD
  const sidecarPath = options.sidecarPath ?? path.join(options.home ?? HOME, '.dsh', 'dsh-skill-hub.json')

  const all = scanSkills(roots)
  const invalid = all.filter(s => s.invalid)
  const excludeNames = options.excludeNames instanceof Set ? options.excludeNames : new Set(options.excludeNames ?? [])
  const quarantinedNames = options.quarantinedNames instanceof Set ? options.quarantinedNames : new Set(options.quarantinedNames ?? [])
  const quarantinedLower = new Set([...quarantinedNames].map(n => String(n).toLowerCase()))
  const kept = all.filter(s => !s.invalid && (!onlyArchived || s.archived) && !excludeNames.has(s.name))
  const { map: attribution, used } = loadSourceAttribution(sidecarPath)
  // upstreams.json（由来源管理/安装流程维护）比旧 hub sidecar 更权威：同名覆盖，修正过期 commit。
  const overrides = options.attributionOverrides instanceof Map ? options.attributionOverrides : new Map(Object.entries(options.attributionOverrides ?? {}))
  let overridden = 0
  for (const [name, src] of overrides) {
    if (!kept.some(s => s.name === name)) continue
    attribution.set(name, src)
    overridden++
  }
  if (overridden > 0) used.push({ repo: 'upstreams.json', ref: null, commit: null, skills: overrides.size, matched: overridden })

  const suppressed = new Set([...(options.suppressAttribution ?? [])].map(n => String(n).toLowerCase()))
  for (const s of kept) s.source = suppressed.has(String(s.name).toLowerCase()) ? null : (attribution.get(s.name) ?? null)

  const byFamily = new Map()
  for (const s of kept) {
    if (!byFamily.has(s.family)) byFamily.set(s.family, [])
    byFamily.get(s.family).push(s)
  }
  const groups = [...byFamily.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([title, skills]) => ({
      title,
      skills: skills.sort((x, y) => x.name.localeCompare(y.name)).map(s => ({
        name: s.name, desc: s.desc, path: s.file, archived: s.archived,
        headings: s.headings ?? [], excerpt: s.excerpt ?? '',
        sha256: s.sha256 ?? null, mtimeMs: s.mtimeMs ?? null, size: s.size ?? null,
        dirSha256: s.dirSha256 ?? null, dirFileCount: s.dirFileCount ?? null,
        ...(quarantinedLower.has(String(s.name).toLowerCase()) ? { quarantined: true } : {}),
        ...(s.source ? { source: s.source } : {}),
      })),
    }))

  atomicWriteFile(outJson, JSON.stringify({
    schemaVersion: 3,
    generatedAt: new Date().toISOString(),
    note: onlyArchived
      ? 'archived skills: present on disk, hidden from the model catalog'
      : 'all local skills',
    count: kept.length,
    roots: roots.map(r => r.id),
    attribution: used,
    groups,
  }, null, 2) + '\n')

  const attributed = kept.filter(s => s.source).length
  const lines = []
  lines.push('# 技能索引（长尾档案，不占上下文）')
  lines.push('')
  lines.push(`> 生成时间：${new Date().toISOString()} ｜ 共 **${kept.length}** 个技能${onlyArchived ? '已从模型目录移出（文件未删除）' : ''}`)
  lines.push(`> 来源归因：${attributed} / ${kept.length} 条可追溯到上游仓库（其余来自 npx skills add 或本地复制）`)
  lines.push('>')
  lines.push('> 用法：`Select-String -Path "$env:USERPROFILE\\.dsh\\skills-INDEX.md" -Pattern "关键词"`，命中后读该条路径的 SKILL.md。')
  lines.push('')
  lines.push('## 分类地图')
  lines.push('')
  lines.push('| 族 | 数量 | 代表技能 |')
  lines.push('|---|---|---|')
  for (const g of groups) {
    const kw = g.skills.slice(0, 6).map(s => s.name).join(' / ')
    lines.push(`| ${g.title} | ${g.skills.length} | ${kw} … |`)
  }
  lines.push('')
  lines.push('## 全部条目')
  lines.push('')
  for (const g of groups) {
    lines.push(`### ${g.title}（${g.skills.length}）`)
    lines.push('')
    for (const s of g.skills) {
      const d = s.desc.length > 140 ? s.desc.slice(0, 137) + '...' : s.desc
      lines.push(`- \`${mdEscape(s.name)}\` — ${d}`)
      lines.push(`  路径: \`${s.path}\``)
      if (s.source?.repo) {
        const sha = s.source.commit ? ` @${s.source.commit.slice(0, 7)}` : ''
        lines.push(`  来源: \`${s.source.repo}${s.source.ref ? '#' + s.source.ref : ''}${sha}\``)
      }
    }
    lines.push('')
  }
  writeMd(outMd, lines.join('\n'))

  return {
    total: all.length,
    indexed: kept.length,
    invalid: invalid.length,
    excluded: all.filter(s => !s.invalid && excludeNames.has(s.name)).length,
    quarantined: kept.filter(s => quarantinedLower.has(String(s.name).toLowerCase())).length,
    withSearchText: kept.filter(s => (s.headings?.length ?? 0) > 0 || (s.excerpt?.length ?? 0) > 0).length,
    invalidSamples: invalid.slice(0, 5).map(s => ({ name: s.name, why: s.invalid })),
    attributed,
    byFamily: groups.map(g => ({ title: g.title, n: g.skills.length })),
    outJson, outMd,
  }
}

function writeMd(outMd, text) {
  atomicWriteFile(outMd, text)
}
