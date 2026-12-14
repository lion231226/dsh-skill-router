// 任务到达时的自动路由：从当轮用户消息抽取任务 → 检索归档技能 → 生成有界的路由卡。
// 纯函数、无 I/O，便于单测；真正的注入在 index.js 的 agent/pre-step 监听器里。
import { searchEntries, applyScoreBoosts } from './search.js'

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

// ── 元对话/元噪声过滤（0.5.0）────────────────────────────────────────────────
// 「测试一下技能路由」「看看路由卡有没有出现」「检查一下这个插件正常吗」是在观察/调试路由插件本身，
// 不是在提出需要长尾技能的任务。若不拦截，会被概念表误配到 TDD / 评审类技能并注入噪音卡。
// 规则保持高精度：只要句子带有明确的开发/编写意图（写测试/开发/实现/重构/优化/修复…），就仍当真实任务。
const ROUTER_META_TERM = /(路由卡|路由提示|路由注入|自动路由|技能路由|路由插件|skill[-_ ]?router|dsh-skill-router)/i
const META_OBSERVE_RE = /(看看|看下|看一下|查看|观察|检查|测试|测一下|测测|验证|确认|日志|状态|正常|有没有|是否|出现|出来|弹出|注入|生效|触发|加载|装好|安装好|启用|关闭|关掉|打开|开启|重载|重启|报错|失败|为什么|怎么又|还在|坏了|异常|不工作|不生效|没用|是什么|介绍|干什么|干嘛的)/
const PLUGIN_STATUS_RE = /(正常|状态|生效|加载|装好|安装好|启用|关闭|关掉|打开|开启|重载|重启|日志|报错|失败|工作|坏了|异常|不工作|不生效|没生效|没反应|有没有|是否)/
const PLUGIN_OBSERVE_RE = /(检查|看看|看一下|看下|查看|观察|测试|测一下|测测|确认|验证|怎么回事|为什么|有没有|是否|吗|么|没|嘛|\?|？)/
// 真实工程意图不能被“元对话”过滤器误杀（0.5.0 评审 M4）：排障/调试/审查/测试边界/TOCTOU 等
// 是在让我们真的做事，不是观察路由插件状态。只有纯状态观察/开关/介绍才静默跳过。
const META_DEV_INTENT_RE = /(写|编写|补写|开发|实现|重构|优化|设计|改造|升级|新增|添加|修复|排查|调试|定位|诊断|审查|评审|边界条件|单元测试|集成测试|回归测试|TOCTOU|竞态条件|漏洞|缺陷|bug|错误|问题|代码|逻辑|源码|函数|模块|为什么.{0,24}(?:不生效|没生效|失败|报错|异常|没用|不工作)|(?:不生效|失败|报错|异常|没生效).{0,16}(?:为什么|原因))/i

/** 是否为关于「本路由插件自身」的元对话/状态检查（应静默跳过，不注入路由卡、不要求澄清）。 */
export function isRouterMetaTask(task) {
  const s = String(task ?? '').trim()
  if (!s) return false
  if (META_DEV_INTENT_RE.test(s)) return false
  if (ROUTER_META_TERM.test(s) && META_OBSERVE_RE.test(s)) return true
  if (/插件/.test(s) && PLUGIN_STATUS_RE.test(s) && PLUGIN_OBSERVE_RE.test(s)) return true
  return false
}

/** 清掉代码块/URL 等噪音，只留适合检索的任务描述文本；元对话/状态检查返回空串（不检索、不注入）。 */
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
  if (isRouterMetaTask(s)) return ''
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
  // 阈值与相对截断一律基于「未加反馈 boost 的基础 BM25F 分数」判定：
  // boost 只在已经过门槛的候选集合内部做有界重排，因此既不会让低于门槛/零匹配的技能凭空出现，
  // 也不会因为负反馈让整张卡被误杀（集合成员不变，仅顺序与展示分数变化）。
  const basePool = searchEntries(entries, clean, 60)
  if (basePool.length === 0) return []
  const top = basePool[0].score
  if (!(top >= opts.minScore)) return []
  const floor = Math.max(opts.minScore, top * opts.relativeCutoff)
  const eligible = basePool.filter(h => h.score >= floor)
  const ranked = opts.boosts ? applyScoreBoosts(eligible, opts.boosts) : eligible
  return ranked.slice(0, clamp(Number(opts.max) || ROUTE_DEFAULTS.max, 1, 6))
}

// 口语化的「测试」常同时涵盖：写/补自动化测试、运行现有测试、做一轮功能验收。用户只说
// 「测试一下」「跑测试」时，路由不应静默丢弃这些说法，也不应直接押注 TDD：先让模型询问澄清。
// A/B 测试/实验是明确的测试类型（专属 ab-test-setup 技能），不应被当成了「测试」口语歧义。
const SPECIFIC_TEST_RE = /(单元测试|集成测试|验收测试|端到端|自动化测试|功能测试|回归测试|冒烟|压力测试|性能测试|测试用例|覆盖率|测试驱动|TDD|e2e|playwright|vitest|jest|pytest|写.{0,4}测试|补.{0,3}测试|加.{0,3}测试|增加.{0,3}测试|测试脚本|测试计划|测试策略|a\/b\s*测试|ab\s*测试|a\/b\s*实验|ab\s*实验|对照实验)/i
const GENERIC_TEST_RE = /(测试|测一下|测测|跑.{0,3}测试|运行.{0,3}测试|执行.{0,3}测试|做.{0,3}测试|testing|test it|run tests?)/i

// ── 泛化短句澄清（0.4.0）────────────────────────────────────────────────────
// 高精度规则：只有整句就是一个（或一串）泛化动作时才触发澄清——允许礼貌/请求前缀、
// 语气词、以及不含具体名词的占位（这个/它/一下）。一旦出现具体对象或额外需求
// （如「优化一下这个 SQL 查询」「润色一下这段文案」「fix the login bug」），整句正则不匹配 → 不打扰。
const ZH_VERBS = '看一下|看下|看看|瞧瞧|瞅瞅|看一眼|改改|修修|弄弄|搞搞|整整|优化|整理|修改|调整|处理|润色|美化|完善|改进|升级|修复|检查|审查|分析|梳理|总结|精简|简化|重构|清理|收拾|排版|重写|改写|设计|评估|调研|研究|翻译|写|做|画|学|改|修|调|看|弄|搞|整'
const ZH_DEMON = '(?:这个东西|那个东西|这个|那个|这里|这里边|这块|这段|这份|这些|它|那样|这样|这件事|东西)'
const ZH_ONCE = '(?:一下下|一下子|一下|一遍|下)'
const ZH_VERB_PHRASE = `(?:${ZH_VERBS})${ZH_ONCE}?${ZH_DEMON}?`
const ZH_GENERIC_RE = new RegExp(`^(?:把|将)?${ZH_DEMON}?${ZH_VERB_PHRASE}(?:(?:和|并|并且|然后|再|顺便|还有|以及|，|,|、)+${ZH_VERB_PHRASE})*$`)
const ZH_PREFIXES = ['麻烦你帮我', '麻烦帮我', '麻烦帮忙', '麻烦你', '麻烦', '请你帮我', '请你', '请帮我', '请帮忙', '请', '能不能帮我', '可不可以帮我', '可以帮我', '能帮我', '你帮我', '您帮我', '帮我', '帮忙', '帮个忙', '给我', '替我', '能不能', '可不可以', '能否', '可以', '顺便', '稍微', '简单', '大概', '先', '那就', '那', '就', '再'].sort((a, b) => b.length - a.length)
const ZH_SUFFIXES = ['好不好', '行不行', '可以吗', '怎么样', '麻烦了', '拜托了', '谢谢啦', '谢啦', '谢谢', '拜托', '吧', '呗', '啊', '呀', '哦', '嗯', '呢', '嘛', '哈', '吗', '么', '噢', '呐', '啦'].sort((a, b) => b.length - a.length)

const EN_PREFIXES = ['please help me', 'can you help me', 'could you help me', 'i want you to', 'i need you to', 'go ahead and', 'help me', 'please', 'pls', 'can you', 'could you', 'would you', 'will you', 'kindly', 'just'].sort((a, b) => b.length - a.length)
const EN_SUFFIXES = ['thank you', 'real quick', 'for me', 'thanks', 'please', 'pls', 'a little', 'a bit', 'slightly', 'quickly', 'first', 'up'].sort((a, b) => b.length - a.length)
const EN_VERB_RE = /^(?:take\s+a\s+look(?:\s+at)?|look\s+at|clean\s+up|tidy\s+up|fix\s+up|sort\s+out|deal\s+with|work\s+on|optimize|optimise|improve|fix|clean|refactor|polish|review|check|handle|organize|organise|tidy|adjust|rewrite|update|edit)/
const EN_OBJECT_RE = /^\s+(?:it|this|that|these|those|them|things|everything|stuff)$/

/** 迭代剥掉整句两端的礼貌前缀、语气词与标点；只做缩短，不会无限循环。 */
function stripAffixes(input, prefixes, suffixes) {
  let s = String(input)
  for (let guard = 0; guard < 16; guard++) {
    const before = s
    s = s.replace(/^[\s"'“”‘’「」『』，,、]+/, '')
    for (const p of prefixes) {
      if (s.length > p.length && s.startsWith(p)) { s = s.slice(p.length).trimStart(); break }
    }
    s = s.replace(/[\s，,、。.!！?？~～…]+$/, '')
    for (const suf of suffixes) {
      if (s.length > suf.length && s.endsWith(suf)) { s = s.slice(0, -suf.length); break }
    }
    if (s === before) break
  }
  return s.trim()
}

function buildGenericClarification(verbs) {
  const uniq = [...new Set(verbs.filter(Boolean))]
  const multi = uniq.length > 1
  const label = uniq.join('、') || '泛化请求'
  const reason = multi
    ? `同时提到了多个泛化动作（${label}），没有说明具体对象、范围或先后顺序`
    : `只有泛化动作（${label}），没有说明具体对象、范围或期望结果`
  const question = multi
    ? `你想处理的具体对象是什么（哪段代码、哪份文档、哪个页面或哪项数据），这几个动作（${label}）的先后顺序或侧重点是什么？`
    : '你想处理的具体对象是什么（哪段代码、哪份文档、哪个页面或哪项数据），希望达到什么结果？'
  return { needed: true, kind: 'generic', reason, question, matched: uniq }
}

function genericClarificationFor(s) {
  // 中文：去掉空白后对整句做锚定匹配，任何具体名词/额外需求都会让匹配失败。
  const zhRaw = s.replace(/\s+/g, '')
  if (zhRaw.length >= 2 && zhRaw.length <= 24) {
    const core = stripAffixes(zhRaw, ZH_PREFIXES, ZH_SUFFIXES)
    if (core && ZH_GENERIC_RE.test(core)) {
      const verbs = core.match(new RegExp(ZH_VERBS, 'g')) ?? []
      return buildGenericClarification(verbs)
    }
  }
  // 英文：小写归一后只允许「动词 + it/this…」这类无对象短句。
  const enRaw = s.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ').trim()
  const enCore = stripAffixes(enRaw, EN_PREFIXES, EN_SUFFIXES).toLowerCase()
  if (enCore && enCore.length <= 64) {
    const m = EN_VERB_RE.exec(enCore)
    if (m) {
      const rest = enCore.slice(m[0].length)
      if (rest === '' || EN_OBJECT_RE.test(rest)) return buildGenericClarification([m[0].replace(/\s+/g, ' ')])
    }
  }
  return null
}

/**
 * 返回 null 或 { needed, reason, question }（0.4.0 泛化澄清额外带 kind:'generic', matched）。
 * 触发条件只有两类高精度情形：
 *   1. 口语「测试」但没说清是写测试/跑测试/做验收（保留 0.3.0 特判与原文案）；
 *   2. 整句只有泛化动作（优化一下/整理一下/改一下/润色一下/帮我看看/处理一下/看看这个…），没有对象和期望。
 * 具体测试需求、带具体对象或明确结果的句子都返回 null。
 */
export function clarificationFor(task) {
  const s = String(task ?? '')
  if (isRouterMetaTask(s)) return null
  if (GENERIC_TEST_RE.test(s)) {
    if (SPECIFIC_TEST_RE.test(s)) return null
    return {
      needed: true,
      reason: '没有说明是要写测试、跑现有测试还是做验收',
      question: '你说的「测试」是指哪一类：给功能写/补自动化测试（TDD）、运行现有测试，还是做功能/界面验收？',
    }
  }
  if (!s.trim()) return null
  return genericClarificationFor(s)
}

const cleanDesc = (s, n = 140) => {
  const d = String(s ?? '').replace(/\s+/g, ' ').trim()
  return d.length > n ? d.slice(0, n - 1) + '…' : d
}

/** 渲染注入到当轮上下文的紧凑路由卡。 */
export function renderRoutingCard(total, hits, options = {}) {
  const c = options.clarification
  if (c?.needed) {
    // 0.3.0 的口语测试特判沿用原文案；0.4.0 的泛化短句用同一结构、换成通用的澄清说明。
    const generic = c.kind === 'generic'
    const lines = [
      '<system-reminder>',
      generic
        ? `[dsh-skill-router · 自动路由] 本轮任务的描述比较简短泛化，${c.reason}。先不要加载或执行任何技能。`
        : `[dsh-skill-router · 自动路由] 本轮任务的测试说法比较口语化，${c.reason}。先不要加载或执行任何技能。`,
      `请先用一句话向用户询问澄清：${c.question}`,
    ]
    if (hits.length) {
      lines.push(generic
        ? '在用户说明具体对象与期望之前，以下候选仅供参考（按相关度排序，暂不加载）：'
        : '如果用户确认属于「写/补自动化测试」方向，以下候选可能适用（按相关度排序，暂不加载）：')
      for (const h of hits) lines.push(`- \`${h.name}\` — ${cleanDesc(h.desc) || '(无描述)'}`)
    }
    lines.push(
      generic
        ? '等用户说明具体对象和期望结果后，再按实际意图选择并调用 load_skill(name) 读取匹配的技能；若只是简单润色/改写或没有明确技能需求，不要硬套技能。'
        : '等用户回答后，再按实际意图选择并调用 load_skill(name) 读取匹配的技能；若用户只是要运行现有测试或做功能/界面验收，不要硬套 TDD 技能。',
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
