// 任务到达时的自动路由：从当轮用户消息抽取任务 → 检索归档技能 → 生成有界的路由卡。
// 纯函数、无 I/O，便于单测；真正的注入在 index.js 的 agent/pre-step 监听器里。
import { searchEntries } from './search.js'

export const ROUTE_DEFAULTS = {
  max: 3,
  /** BM25F 分数下限：低于它视为没有足够贴切的候选，整张卡都不注入（实测噪声多在 13 以下）。 */
  minScore: 13,
  /** 相对截断：只保留分数不低于第一名这个比例的候选。 */
  relativeCutoff: 0.28,
  maxTaskChars: 6000,
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))

/**
 * 从 pre-step 的 claimed 消息里取任务输入：直接用户消息（user）与主代理派给子代理的任务（agent-message）。
 * 技能目录、技能注入、旧路由卡、子代理结算通知等其它 source 一律跳过，避免把上下文噪音当任务。
 */
export function extractUserTask(messages) {
  const texts = []
  for (const m of messages ?? []) {
    if (!m || m.role !== 'user') continue
    const kind = m.source?.kind
    if (kind !== 'user' && kind !== 'agent-message') continue
    for (const b of m.content ?? []) {
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text)
    }
  }
  return texts.join('\n').trim()
}

/** 清掉代码块/URL 等噪音，只留适合检索的任务描述文本。 */
export function cleanTaskText(task, maxChars = ROUTE_DEFAULTS.maxTaskChars) {
  let s = String(task ?? '')
  // 用户显式 /skill-name 手势由 DSH 原生处理，不再重复注入
  if (/^\s*\/[a-z0-9][a-z0-9-]*/i.test(s)) return ''
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[a-f0-9]{24,}/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.slice(0, maxChars)
}

/**
 * 针对一条用户任务检索最可能适用的归档技能。
 * 返回 [] 表示「没有足够可信的候选」——此时不要注入任何东西，避免每轮制造噪音。
 */
export function routeTask(entries, task, options = {}) {
  const opts = { ...ROUTE_DEFAULTS, ...options }
  const clean = cleanTaskText(task, opts.maxTaskChars)
  if (clean.length < 4 || !Array.isArray(entries) || entries.length === 0) return []
  const pool = searchEntries(entries, clean, 60)
  if (pool.length === 0) return []
  const top = pool[0].score
  if (!(top >= opts.minScore)) return []
  const floor = Math.max(opts.minScore, top * opts.relativeCutoff)
  return pool.filter(h => h.score >= floor).slice(0, clamp(Number(opts.max) || ROUTE_DEFAULTS.max, 1, 6))
}

const cleanDesc = (s, n = 140) => {
  const d = String(s ?? '').replace(/\s+/g, ' ').trim()
  return d.length > n ? d.slice(0, n - 1) + '…' : d
}

/** 渲染注入到当轮上下文的紧凑路由卡。 */
export function renderRoutingCard(total, hits) {
  const lines = [
    '<system-reminder>',
    `[dsh-skill-router · 自动路由] 已根据本轮任务自动检索 ${total} 条已归档长尾技能，以下候选可能适用（按相关度排序）：`,
  ]
  for (const h of hits) {
    const why = Array.isArray(h.matchedConcepts) && h.matchedConcepts.length
      ? `（匹配：${h.matchedConcepts.slice(0, 3).join('、')}）`
      : ''
    lines.push(`- \`${h.name}\`${why} — ${cleanDesc(h.desc) || '(无描述)'}`)
  }
  lines.push(
    '如果候选确实匹配当前任务（包括需求还很模糊、但需要专门方法或流程时），请在动手前先调用 load_skill(name) 读取并遵循其正文；可加载多个真正适用的技能，不要只凭这里的摘要执行。都不贴切就忽略本提示，也可用 search_skills 自行补充检索。已归档技能只能用 load_skill 加载，内置 skill 工具无法加载它们。',
    '</system-reminder>',
  )
  return lines.join('\n')
}
