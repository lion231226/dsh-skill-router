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
  if (clean.length < 1 || !Array.isArray(entries) || entries.length === 0) return []
  const pool = searchEntries(entries, clean, 60)
  if (pool.length === 0) return []
  const top = pool[0].score
  if (!(top >= opts.minScore)) return []
  const floor = Math.max(opts.minScore, top * opts.relativeCutoff)
  return pool.filter(h => h.score >= floor).slice(0, clamp(Number(opts.max) || ROUTE_DEFAULTS.max, 1, 6))
}

// 口语化的「测试」常同时涵盖：写/补自动化测试、运行现有测试、做一轮功能验收。用户只说
// 「测试一下」「跑测试」时，路由不应静默丢弃这些说法，也不应直接押注 TDD：先让模型询问澄清。
const SPECIFIC_TEST_RE = /(单元测试|集成测试|验收测试|端到端|自动化测试|功能测试|回归测试|冒烟|压力测试|性能测试|测试用例|覆盖率|测试驱动|TDD|e2e|playwright|vitest|jest|pytest|写.{0,4}测试|补.{0,3}测试|加.{0,3}测试|增加.{0,3}测试|测试脚本|测试计划|测试策略)/i
const GENERIC_TEST_RE = /(测试|测一下|测测|跑.{0,3}测试|运行.{0,3}测试|执行.{0,3}测试|做.{0,3}测试|testing|test it|run tests?)/i

/** 返回 null 或 { needed, reason, question }。仅标记「口语测试但没说清哪类测试」的情形。 */
export function clarificationFor(task) {
  const s = String(task ?? '')
  if (!GENERIC_TEST_RE.test(s)) return null
  if (SPECIFIC_TEST_RE.test(s)) return null
  return {
    needed: true,
    reason: '没有说明是要写测试、跑现有测试还是做验收',
    question: '你说的「测试」是指哪一类：给功能写/补自动化测试（TDD）、运行现有测试，还是做功能/界面验收？',
  }
}

const cleanDesc = (s, n = 140) => {
  const d = String(s ?? '').replace(/\s+/g, ' ').trim()
  return d.length > n ? d.slice(0, n - 1) + '…' : d
}

/** 渲染注入到当轮上下文的紧凑路由卡。 */
export function renderRoutingCard(total, hits, options = {}) {
  const c = options.clarification
  if (c?.needed) {
    const lines = [
      '<system-reminder>',
      `[dsh-skill-router · 自动路由] 本轮任务的测试说法比较口语化，${c.reason}。先不要加载或执行任何技能。`,
      `请先用一句话向用户询问澄清：${c.question}`,
    ]
    if (hits.length) {
      lines.push('如果用户确认属于「写/补自动化测试」方向，以下候选可能适用（按相关度排序，暂不加载）：')
      for (const h of hits) lines.push(`- \`${h.name}\` — ${cleanDesc(h.desc) || '(无描述)'}`)
    }
    lines.push(
      '等用户回答后，再按实际意图选择并调用 load_skill(name) 读取匹配的技能；若用户只是要运行现有测试或做功能/界面验收，不要硬套 TDD 技能。',
      '</system-reminder>',
    )
    return lines.join('\n')
  }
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
