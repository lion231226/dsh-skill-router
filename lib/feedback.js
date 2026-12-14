// 检索反馈闭环（0.5.0）：本地持久化用户对技能「是否有帮助」的反馈，并换算成有界、温和的排序 boost。
//
// 设计约束：
//   - 零外部依赖、纯本地：默认写入 ~/.dsh/skill-router/feedback.json（遵循 DSH_SKILL_ROUTER_HOME / opts.home）。
//   - 输入严格校验：技能名必须是安全的单段目录名（字母数字开头，仅字母数字 . _ -，禁止 .. 与路径分隔符）；
//     helpful 必须是布尔值（不接受 "true"/1 之类的真值强转）。
//   - 原子写 + 文件锁：复用 lib/store.js 的 withFileLock / atomicWriteJson，避免并发写坏 JSON。
//   - 历史有界：只保留最近 MAX_HISTORY 条；boost 只看每个技能最近 PER_SKILL_WINDOW 条反馈，
//     按 ±BOOST_STEP 累加并 clamp 到 ±MAX_ABS_BOOST（默认 ±0.15），即 score 最多上下浮动 15%。
//   - boost 是「乘性」的：最终分数 = 基础分 * (1 + boost)。负 boost 不会把分数打到 0 或负数，
//     helpful → 正分，not-helpful → 负分；helpful 与 not-helpful 相互抵消。
//   - 本模块不参与检索热路径的自动读取：searchEntries / routeTask 是纯函数，只有调用方显式传入
//     getBoosts() 的结果（或 options）时才生效。这样测试/评测可用临时目录或零依赖 fixture 完全隔离。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteJson, readJsonSafe, withFileLock } from './store.js'

export const FEEDBACK_VERSION = 1
/** 反馈历史最多保留的条数（超出后丢弃最旧的）。 */
export const MAX_HISTORY = 500
/** 计算一个技能的 boost 时只看它最近多少条反馈，避免历史过拟合。 */
export const PER_SKILL_WINDOW = 20
/** 每条净 helpful 反馈带来的乘性增减幅（+0.05 表示分数 +5%）。 */
export const BOOST_STEP = 0.05
/** boost 的绝对值上限：分数最多乘以 1.15 或 0.85。 */
export const MAX_ABS_BOOST = 0.15
export const MAX_REASON_CHARS = 500
export const MAX_SESSION_ID_CHARS = 128
export const MAX_FEEDBACK_ITEMS_OPTION = 5000
/** 安全技能名：单段目录名风格，限定 ASCII 字母数字与 . _ -，且必须以字母数字开头。 */
export const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
const round = (n, digits = 4) => Number(Number(n).toFixed(digits))

function emptyDoc() {
  return { version: FEEDBACK_VERSION, updatedAt: null, items: [] }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 校验并返回规范化后的技能名；不合法时抛出 TypeError / RangeError。 */
export function validateSkillName(raw) {
  if (typeof raw !== 'string') throw new TypeError('feedback.skill must be a string')
  const name = raw.trim()
  if (!name) throw new RangeError('feedback.skill must not be empty')
  if (name.includes('..') || !SKILL_NAME_RE.test(name)) {
    throw new RangeError('feedback.skill must be a safe single-segment name (letters, digits, dot, underscore, hyphen; max 128 chars)')
  }
  return name
}

function sanitizeText(raw, maxChars, field) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new TypeError(`feedback.${field} must be a string when provided`)
  // 去掉除 \t \n \r 之外的控制字符，压缩首尾空白并限长。
  const clean = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxChars)
  return clean || undefined
}

function normalizeStoredItem(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.skill !== 'string' || typeof raw.helpful !== 'boolean') return null
  let skill
  try { skill = validateSkillName(raw.skill) } catch { return null }
  const item = { skill, helpful: raw.helpful }
  if (typeof raw.reason === 'string') {
    const reason = raw.reason.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_REASON_CHARS)
    if (reason) item.reason = reason
  }
  if (typeof raw.sessionId === 'string') {
    const sessionId = raw.sessionId.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_SESSION_ID_CHARS)
    if (sessionId) item.sessionId = sessionId
  }
  item.ts = typeof raw.ts === 'string' && raw.ts.trim() ? raw.ts : null
  return item
}

function normalizeMaxHistory(opts) {
  const raw = Number(opts?.maxHistory)
  if (!Number.isFinite(raw)) return MAX_HISTORY
  return clamp(Math.floor(raw), 1, MAX_FEEDBACK_ITEMS_OPTION)
}

/** 解析 feedback.json 的绝对路径。opts.file 优先；否则基于 opts.home / DSH_SKILL_ROUTER_HOME / os.homedir()。 */
export function feedbackFilePath(opts = {}) {
  if (typeof opts?.file === 'string' && opts.file.trim()) return path.resolve(opts.file.trim())
  const home = typeof opts?.home === 'string' && opts.home.trim()
    ? opts.home.trim()
    : (process.env.DSH_SKILL_ROUTER_HOME || os.homedir())
  return path.join(home, '.dsh', 'skill-router', 'feedback.json')
}

/** 读取反馈文档。文件缺失、损坏或结构异常时返回空文档（不抛异常）；非法条目会被过滤，历史按上界截断。 */
export function loadFeedback(opts = {}) {
  const file = feedbackFilePath(opts)
  const raw = readJsonSafe(file, null)
  if (!isPlainObject(raw) || !Array.isArray(raw.items)) return emptyDoc()
  const items = []
  for (const entry of raw.items) {
    const item = normalizeStoredItem(entry)
    if (item) items.push(item)
  }
  const maxHistory = normalizeMaxHistory(opts)
  const bounded = items.length > maxHistory ? items.slice(-maxHistory) : items
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : (bounded.length ? bounded[bounded.length - 1].ts ?? null : null)
  return { version: FEEDBACK_VERSION, updatedAt, items: bounded }
}

function groupBySkill(items) {
  const bySkill = new Map()
  for (const item of items) {
    const key = item.skill.toLowerCase()
    let bucket = bySkill.get(key)
    if (!bucket) {
      bucket = { key, skill: item.skill, items: [] }
      bySkill.set(key, bucket)
    }
    bucket.skill = item.skill
    bucket.items.push(item)
  }
  return bySkill
}

function boostForItems(skillItems) {
  const recent = skillItems.slice(-PER_SKILL_WINDOW)
  let net = 0
  for (const item of recent) net += item.helpful ? 1 : -1
  return round(clamp(net * BOOST_STEP, -MAX_ABS_BOOST, MAX_ABS_BOOST))
}

function summarizeSkill(bucket) {
  let helpful = 0
  for (const item of bucket.items) if (item.helpful) helpful++
  const total = bucket.items.length
  const notHelpful = total - helpful
  return {
    skill: bucket.skill,
    total,
    helpful,
    notHelpful,
    helpfulRate: total ? round(helpful / total, 3) : 0,
    boost: boostForItems(bucket.items),
    lastAt: bucket.items[bucket.items.length - 1]?.ts ?? null,
  }
}

/**
 * 记录一条反馈：{ skill, helpful, reason?, sessionId? }。
 * opts: { home?, file?, maxHistory? }。返回 { ok, entry, boost, skill:{...统计}, total, path }。
 * 输入非法时抛 TypeError / RangeError，且不会创建/改写文件。
 */
export function recordFeedback(input, opts = {}) {
  if (!isPlainObject(input)) throw new TypeError('recordFeedback expects an object { skill, helpful, reason?, sessionId? }')
  const skill = validateSkillName(input.skill)
  if (typeof input.helpful !== 'boolean') throw new TypeError('feedback.helpful must be a boolean (true=helpful, false=not-helpful)')
  const reason = sanitizeText(input.reason, MAX_REASON_CHARS, 'reason')
  const sessionId = sanitizeText(input.sessionId, MAX_SESSION_ID_CHARS, 'sessionId')
  if (opts !== undefined && opts !== null && !isPlainObject(opts)) throw new TypeError('recordFeedback opts must be an object')

  const file = feedbackFilePath(opts ?? {})
  const maxHistory = normalizeMaxHistory(opts)
  return withFileLock(`${file}.lock`, () => {
    const doc = loadFeedback({ ...(opts ?? {}), file })
    const entry = { skill, helpful: input.helpful }
    if (reason !== undefined) entry.reason = reason
    if (sessionId !== undefined) entry.sessionId = sessionId
    entry.ts = new Date().toISOString()
    const items = [...doc.items, entry]
    const bounded = items.length > maxHistory ? items.slice(-maxHistory) : items
    const next = { version: FEEDBACK_VERSION, updatedAt: entry.ts, items: bounded }
    atomicWriteJson(file, next)
    const bucket = groupBySkill(bounded).get(skill.toLowerCase())
    const stats = summarizeSkill(bucket)
    return { ok: true, entry, boost: stats.boost, skill: stats, total: bounded.length, path: file }
  })
}

/**
 * 返回有界 boost 表：Map<小写技能名, signed boost>（只含非零项）。
 * boost = clamp((最近 PER_SKILL_WINDOW 条中 helpful 数 - not-helpful 数) * BOOST_STEP, -MAX_ABS_BOOST, +MAX_ABS_BOOST)。
 */
export function getBoosts(opts = {}) {
  const doc = loadFeedback(opts)
  const boosts = new Map()
  for (const bucket of groupBySkill(doc.items).values()) {
    const boost = boostForItems(bucket.items)
    if (boost !== 0) boosts.set(bucket.key, boost)
  }
  return boosts
}

/** 反馈摘要（纯 JSON，可安全序列化给 doctor / 设置页 / 审计）。 */
export function feedbackSummary(opts = {}) {
  const file = feedbackFilePath(opts)
  const doc = loadFeedback(opts)
  let helpful = 0
  for (const item of doc.items) if (item.helpful) helpful++
  const total = doc.items.length
  const notHelpful = total - helpful
  const skills = [...groupBySkill(doc.items).values()].map(summarizeSkill)
    .sort((a, b) => b.total - a.total || a.skill.localeCompare(b.skill))
  const recent = doc.items.slice(-10).reverse().map(item => ({ ...item }))
  return {
    version: FEEDBACK_VERSION,
    path: file,
    updatedAt: doc.updatedAt,
    total,
    helpful,
    notHelpful,
    helpfulRate: total ? round(helpful / total, 3) : 0,
    boostedSkills: skills.filter(s => s.boost !== 0).length,
    skills,
    recent,
  }
}

/** 清空反馈文件（测试/用户显式重置用）。返回 { ok, path, removed }；文件不存在视为成功。 */
export function resetFeedback(opts = {}) {
  const file = feedbackFilePath(opts)
  return withFileLock(`${file}.lock`, () => {
    let removed = false
    try {
      fs.unlinkSync(file)
      removed = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return { ok: true, path: file, removed }
  })
}
