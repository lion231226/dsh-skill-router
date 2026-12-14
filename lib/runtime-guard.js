// 运行时工具护栏（无外部依赖，纯 Node）：
//   - 会话级追踪已加载技能及其信任级别（local/unknown 视为未信任；trusted/known-source 可信）
//   - 仅当会话加载过未信任技能时，对高风险工具调用要求宿主确认（ask）或拒绝（deny）
//   - 通过真实 DSH 钩子 `tools/pre-execute`（cordis waterfall）在执行工具体之前生效
//
// 真实宿主契约（DSH 0.3.0-rc.2，app.asar 内源码实证，详见
// docs/superpowers/specs/2026-12-14-runtime-guard-findings.md）：
//   ctx.on('tools/pre-execute', async (exec, next) => PreToolDecision, { prepend })
//   exec: { callId, rootCallId, name, arguments, agent?, signal, ... }
//   decision: { kind:'allow' } | { kind:'deny', reason, info? } | { kind:'cancel' }
//             | { kind:'ask', reason?, displayReason? }
//   ask 由宿主审批服务解析：只有 allowed-once 放行；没有审批服务/agent/通道时按
//   APPROVAL_UNAVAILABLE 拒绝。因此默认 action:'ask' 在无审批通道时会安全降级为拒绝。
//
// 说明：本模块只在内存中保存会话状态（不落盘），避免旧进程的信任状态污染新会话；
// 会话清理由 resetSession / noteSkillUnloaded / session/disposed / dispose 提供。
import { scanToolCall, trustLevel as deriveTrustLevel } from './guard.js'

export const RUNTIME_GUARD_VERSION = '0.5.0'
export const HOST_HOOK_EVENT = 'tools/pre-execute'
export const SESSION_DISPOSED_EVENT = 'session/disposed'

/** 护栏识别的风险类别（由 scanToolCall 的 findings 归类而来）。 */
export const RISK_CATEGORIES = Object.freeze([
  'credentials',
  'exfiltration',
  'destructive',
  'download-execute',
])

const DEFAULT_TRUSTED_LEVELS = Object.freeze(['trusted', 'known-source'])

export const DEFAULT_POLICY = Object.freeze({
  /** false 时完全停用（所有调用直接放行）。 */
  enabled: true,
  /** 触发时给宿主的决策：'ask'（要求确认；无审批通道时宿主拒绝）或 'deny'（直接拒绝）。 */
  action: 'ask',
  /** true（默认）：仅当当前会话加载过未信任技能时才启用护栏。false：所有会话都检查。 */
  onlyAfterUntrustedSkill: true,
  /** 视为可信的 trustLevel；其余（包括 local/unknown/缺失/未知值）都按未信任处理。 */
  trustedTrustLevels: [...DEFAULT_TRUSTED_LEVELS],
  /** 启用拦截的风险类别；空数组表示不拦截任何类别。 */
  riskCategories: [...RISK_CATEGORIES],
  /** 评估过程抛错时是否 fail-closed（拒绝）。默认 false：记审计/日志后放行 next()。 */
  failClosed: false,
  /** 拒绝/确认理由前缀。 */
  reasonPrefix: 'Runtime guard',
})

const CREDENTIAL_FINDING_IDS = new Set([
  'credential_read_command',
  'credential_read_instruction',
  'tool_sensitive_path_access',
])

const DOWNLOAD_EXEC_FINDING_IDS = new Set([
  'remote_pipe_shell',
  'base64_pipe_shell',
  'eval_remote',
  'script_download_execute',
  'script_encoded_powershell',
  'script_obfuscated_eval',
  'script_reverse_shell',
  'script_reverse_shell_py',
])

function clonePolicy(policy) {
  return {
    ...policy,
    trustedTrustLevels: [...policy.trustedTrustLevels],
    riskCategories: [...policy.riskCategories],
  }
}

/**
 * 归一化策略（纯函数，不修改入参）：未提供的字段用默认值，非法/未知值回退到安全默认。
 * @param {object} [input]
 * @returns {typeof DEFAULT_POLICY}
 */
export function resolvePolicy(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return clonePolicy(DEFAULT_POLICY)
  const action = input.action === 'deny' ? 'deny' : 'ask'
  const trustedRaw = Array.isArray(input.trustedTrustLevels)
    ? input.trustedTrustLevels.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim().toLowerCase())
    : null
  const trustedTrustLevels = trustedRaw && trustedRaw.length
    ? [...new Set(trustedRaw)]
    : [...DEFAULT_TRUSTED_LEVELS]
  let riskCategories
  if (input.riskCategories === undefined) {
    riskCategories = [...RISK_CATEGORIES]
  } else if (Array.isArray(input.riskCategories)) {
    const wanted = new Set(input.riskCategories.filter(v => typeof v === 'string').map(v => v.trim().toLowerCase()))
    riskCategories = RISK_CATEGORIES.filter(category => wanted.has(category))
  } else {
    riskCategories = [...RISK_CATEGORIES]
  }
  const reasonPrefix = typeof input.reasonPrefix === 'string' && input.reasonPrefix.trim()
    ? input.reasonPrefix.trim()
    : DEFAULT_POLICY.reasonPrefix
  return {
    enabled: input.enabled !== false,
    action,
    onlyAfterUntrustedSkill: input.onlyAfterUntrustedSkill !== false,
    trustedTrustLevels,
    riskCategories,
    failClosed: input.failClosed === true,
    reasonPrefix,
  }
}

/**
 * 归一化单个已加载技能记录（纯函数）。缺失 trustLevel 时尝试按 guard.trustLevel 从来源推导；
 * 无来源信息则记为 unknown（未信任）。
 * @returns {{name:string|null,trustLevel:string,trusted:boolean,sha256:string|null}}
 */
export function normalizeSkillRecord(skillInfo, policy = DEFAULT_POLICY) {
  const resolved = resolvePolicy(policy)
  let rawName = ''
  let rawLevel = ''
  let rawSha = null
  if (typeof skillInfo === 'string') {
    rawName = skillInfo
    rawLevel = 'unknown'
  } else if (skillInfo && typeof skillInfo === 'object') {
    rawName = String(skillInfo.name ?? skillInfo.skill ?? skillInfo.id ?? '').trim()
    rawLevel = skillInfo.trustLevel ?? skillInfo.trust ?? skillInfo.level ?? ''
    if (!rawLevel) {
      // 只有明确带来源/可信标记时才从原始条目推导，避免把「仅 name」误判为 local。
      if (skillInfo.trusted === true || skillInfo.source) rawLevel = deriveTrustLevel(skillInfo)
      else rawLevel = 'unknown'
    }
    const sha = skillInfo.sha256 ?? skillInfo.hash ?? null
    rawSha = typeof sha === 'string' && sha.trim() ? sha.trim().toLowerCase() : null
  }
  const trustLevel = String(rawLevel || 'unknown').trim().toLowerCase() || 'unknown'
  return {
    name: rawName.trim() || null,
    trustLevel,
    trusted: resolved.trustedTrustLevels.includes(trustLevel),
    sha256: rawSha,
  }
}

/** 纯函数：该技能记录在当前策略下是否可信。 */
export function isTrustedSkill(skillInfo, policy = DEFAULT_POLICY) {
  return normalizeSkillRecord(skillInfo, policy).trusted
}

/**
 * 纯函数：把一个 scanToolCall finding 归到护栏风险类别之一；无关/低危提示返回 null。
 * 注意：sensitive_path_reference（仅提到敏感路径）不归类；写入 .env 等
 * tool_sensitive_path_access（medium）归入 credentials。
 */
export function riskCategoryOf(finding) {
  if (!finding || typeof finding !== 'object') return null
  const id = String(finding.id ?? finding.rule ?? '')
  const category = String(finding.category ?? '')
  if (category === 'exfiltration' || id.startsWith('exfil_')) return 'exfiltration'
  if (category === 'destructive-command' || id.startsWith('destructive_')) return 'destructive'
  if (
    category === 'remote-execution'
    || category === 'executable'
    || DOWNLOAD_EXEC_FINDING_IDS.has(id)
  ) return 'download-execute'
  if (category === 'sensitive-data' && CREDENTIAL_FINDING_IDS.has(id)) return 'credentials'
  return null
}

function selectRiskFindings(scan, policy) {
  const enabled = new Set(policy.riskCategories)
  const foundCategories = new Set()
  const findings = []
  for (const finding of Array.isArray(scan?.findings) ? scan.findings : []) {
    const riskCategory = riskCategoryOf(finding)
    if (!riskCategory || !enabled.has(riskCategory)) continue
    foundCategories.add(riskCategory)
    findings.push({
      id: String(finding.id ?? finding.rule ?? 'risk'),
      riskCategory,
      sourceCategory: finding.category ?? null,
      severity: finding.severity ?? null,
      message: String(finding.message ?? ''),
    })
  }
  // 固定顺序，保证纯函数结果稳定、审计可比较。
  const categories = RISK_CATEGORIES.filter(category => foundCategories.has(category))
  return { categories, findings }
}

/**
 * 纯策略入口：根据工具名、参数、已加载技能和策略，给出护栏决策。
 * 不读写会话存储、不产生审计/日志、不修改入参。返回的决策形状与宿主 PreToolDecision 一致。
 *
 * @param {string} toolName
 * @param {unknown} args 工具参数（宿主中为 exec.arguments）
 * @param {{policy?:object, loadedSkills?:Array<object|string>}} [options]
 */
export function assessToolCall(toolName, args, options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {}
  const policy = resolvePolicy(safeOptions.policy)
  const loadedSkills = (Array.isArray(safeOptions.loadedSkills) ? safeOptions.loadedSkills : [])
    .map(skill => normalizeSkillRecord(skill, policy))
  const untrusted = loadedSkills.filter(skill => !skill.trusted)
  const untrustedNames = untrusted.map(skill => skill.name ?? '(unnamed)')
  const tool = String(toolName ?? '')

  const base = {
    toolName: tool,
    guarded: false,
    active: false,
    action: 'allow',
    kind: 'allow',
    decision: { kind: 'allow' },
    reason: '',
    riskCategories: [],
    findingIds: [],
    findings: [],
    scan: null,
    scanVerdict: null,
    riskScore: 0,
    loadedSkills,
    untrustedSkills: untrustedNames,
  }

  if (!policy.enabled) {
    return { ...base, reason: 'runtime guard disabled by policy' }
  }
  if (policy.onlyAfterUntrustedSkill && untrusted.length === 0) {
    return { ...base, reason: 'no untrusted skill loaded in this session' }
  }

  let scan
  try {
    scan = scanToolCall(tool, args)
  } catch (error) {
    // 纯入口不吞错：让调用方决定 fail-open / fail-closed；install 的监听器负责兜底。
    throw error
  }
  const scanSummary = {
    verdict: scan?.verdict ?? 'allow',
    riskScore: Number.isFinite(scan?.riskScore) ? scan.riskScore : 0,
  }
  const guardedBase = {
    ...base,
    guarded: true,
    scan: scanSummary,
    scanVerdict: scanSummary.verdict,
    riskScore: scanSummary.riskScore,
  }
  const selected = selectRiskFindings(scan, policy)
  if (!selected.categories.length) {
    return { ...guardedBase, reason: 'no enabled high-risk finding' }
  }

  const names = untrustedNames.length ? untrustedNames.join(', ') : '(policy-wide guard)'
  const riskText = selected.categories.join(', ')
  const prefix = policy.reasonPrefix
  const action = policy.action
  const subject = `tool "${tool}"`
  const reason = action === 'deny'
    ? `${prefix}: denied ${subject} — high-risk operation (${riskText}) in a session with untrusted skill(s): ${names}.`
    : `${prefix}: confirmation required for ${subject} — high-risk operation (${riskText}) in a session with untrusted skill(s): ${names}.`
  const decision = action === 'deny'
    ? { kind: 'deny', reason }
    : {
        kind: 'ask',
        reason,
        displayReason: {
          en: `Untrusted skill(s) loaded in this session (${names}). Allow this high-risk tool call (${riskText})?`,
          zh: `本会话已加载未信任技能（${names}），此工具调用被判定为高风险（${riskText}）。是否允许本次执行？`,
        },
      }
  return {
    ...guardedBase,
    action,
    kind: action,
    decision,
    reason,
    riskCategories: selected.categories,
    findingIds: selected.findings.map(finding => finding.id),
    findings: selected.findings,
  }
}

/**
 * 从工具执行对象 / 会话对象 / 字符串中提取会话 id。
 * 真实 DSH：exec.agent.session.id（Session 的 readonly id 来自 header）；也兼容 ctx.sessionId。
 */
export function sessionIdOf(source) {
  const pick = value => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      return trimmed || null
    }
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    return null
  }
  if (typeof source === 'string' || typeof source === 'number') return pick(source)
  if (!source || typeof source !== 'object') return null
  const candidates = [
    source.sessionId,
    source.session?.id,
    source.agent?.session?.id,
    source.agent?.sessionId,
  ]
  for (const candidate of candidates) {
    const id = pick(candidate)
    if (id) return id
  }
  return null
}

/**
 * 创建运行时护栏实例。
 * @param {{home?:string, policy?:object, audit?:(event:object)=>void, logger?:object, maxRecent?:number}} [options]
 */
export function createRuntimeGuard(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  if (opts.audit !== undefined && typeof opts.audit !== 'function') {
    throw new TypeError('createRuntimeGuard: options.audit must be a function')
  }
  const home = typeof opts.home === 'string' ? opts.home : null
  const audit = typeof opts.audit === 'function' ? opts.audit : null
  const logger = opts.logger ?? null
  const maxRecent = Number.isInteger(opts.maxRecent) && opts.maxRecent > 0 ? opts.maxRecent : 50
  let policy = resolvePolicy(opts.policy)

  /** @type {Map<string, Map<string, {name:string,trustLevel:string,trusted:boolean,sha256:string|null,loadedAt:string,updatedAt:string}>>} */
  const sessions = new Map()
  const recent = []
  const stats = {
    assessments: 0,
    guardActive: 0,
    triggered: 0,
    asks: 0,
    denies: 0,
    superseded: 0,
    allows: 0,
    errors: 0,
  }
  let activeDisposer = null

  const warn = message => {
    try { logger?.warn?.(message) } catch { /* 日志失败不影响护栏 */ }
  }
  const emitAudit = event => {
    if (!audit) return
    const record = { ts: new Date().toISOString(), ...event }
    try {
      const result = audit(record)
      if (result && typeof result.then === 'function') {
        result.catch(error => warn(`[dsh-skill-router] runtime guard audit failed: ${String(error?.message ?? error)}`))
      }
    } catch (error) {
      warn(`[dsh-skill-router] runtime guard audit failed: ${String(error?.message ?? error)}`)
    }
  }

  function noteSkillLoaded(sessionId, skillInfo) {
    const sid = sessionIdOf(sessionId)
    if (!sid) {
      warn('[dsh-skill-router] runtime guard noteSkillLoaded ignored: missing sessionId')
      return false
    }
    const record = normalizeSkillRecord(skillInfo, policy)
    if (!record.name) {
      warn('[dsh-skill-router] runtime guard noteSkillLoaded ignored: missing skill name')
      return false
    }
    const map = sessions.get(sid) ?? new Map()
    const key = record.name.toLowerCase()
    const previous = map.get(key)
    const now = new Date().toISOString()
    const stored = {
      name: record.name,
      trustLevel: record.trustLevel,
      trusted: record.trusted,
      sha256: record.sha256,
      loadedAt: previous?.loadedAt ?? now,
      updatedAt: now,
    }
    map.set(key, stored)
    sessions.set(sid, map)
    emitAudit({
      event: 'runtime_guard_skill_loaded',
      type: 'skill_loaded',
      sessionId: sid,
      name: stored.name,
      trustLevel: stored.trustLevel,
      trusted: stored.trusted,
      sha256: stored.sha256,
    })
    return true
  }

  function resetSession(sessionId) {
    const sid = sessionIdOf(sessionId)
    if (!sid) return false
    const existed = sessions.delete(sid)
    if (existed) {
      emitAudit({ event: 'runtime_guard_session_reset', type: 'session_reset', sessionId: sid })
    }
    return existed
  }

  function noteSkillUnloaded(sessionId, skillName) {
    const sid = sessionIdOf(sessionId)
    if (!sid) return false
    const map = sessions.get(sid)
    if (!map) return false
    if (skillName === undefined || skillName === null || String(skillName).trim() === '') {
      return resetSession(sid)
    }
    const name = String(skillName).trim()
    const key = name.toLowerCase()
    if (!map.has(key)) return false
    map.delete(key)
    if (map.size === 0) sessions.delete(sid)
    emitAudit({
      event: 'runtime_guard_skill_unloaded',
      type: 'skill_unloaded',
      sessionId: sid,
      name,
    })
    return true
  }

  function clearSessions() {
    const count = sessions.size
    sessions.clear()
    if (count > 0) {
      emitAudit({ event: 'runtime_guard_sessions_cleared', type: 'sessions_cleared', sessions: count })
    }
    return count
  }

  function loadedSkillsFor(sid) {
    if (!sid) return []
    const map = sessions.get(sid)
    return map ? [...map.values()].map(skill => ({ ...skill })) : []
  }

  /** 只读评估：不写审计/统计、不改状态。ctx 可为 ToolExecution、{sessionId} 或会话 id 字符串。 */
  function assess(toolName, args, ctx) {
    const sid = sessionIdOf(ctx)
    const result = assessToolCall(toolName, args, { policy, loadedSkills: loadedSkillsFor(sid) })
    return { ...result, sessionId: sid }
  }

  function recordRecent(entry) {
    recent.push(entry)
    if (recent.length > maxRecent) recent.splice(0, recent.length - maxRecent)
  }

  function snapshot() {
    const sessionList = []
    let loadedSkillCount = 0
    for (const [sessionId, map] of sessions) {
      const skills = [...map.values()].map(skill => {
        const trusted = policy.trustedTrustLevels.includes(skill.trustLevel)
        return { ...skill, trusted }
      })
      loadedSkillCount += skills.length
      sessionList.push({
        sessionId,
        skills,
        hasUntrusted: skills.some(skill => !skill.trusted),
      })
    }
    return {
      version: RUNTIME_GUARD_VERSION,
      home,
      hook: { event: HOST_HOOK_EVENT, installed: Boolean(activeDisposer) },
      policy: clonePolicy(policy),
      sessions: sessionList,
      sessionCount: sessions.size,
      loadedSkillCount,
      stats: { ...stats },
      recentDecisions: recent.map(entry => ({
        ...entry,
        riskCategories: [...entry.riskCategories],
        findingIds: [...entry.findingIds],
        untrustedSkills: [...entry.untrustedSkills],
      })),
    }
  }

  function setPolicy(nextPolicy) {
    policy = resolvePolicy(nextPolicy)
    return clonePolicy(policy)
  }

  /**
   * 安装宿主钩子。返回幂等 disposer；dispose 时移除 tools/pre-execute 与 session/disposed 监听，
   * 默认同时清空会话状态与 recent 记录。安装完成后再次 install 会抛错（先 dispose 再重装）。
   * @param {{on:(event:string, listener:Function, options?:object)=>(()=>boolean|void)}} ctx cordis Context
   * @param {{prepend?:boolean, observeSessionDisposal?:boolean, clearSessionsOnDispose?:boolean}} [installOpts]
   */
  function install(ctx, installOpts = {}) {
    if (!ctx || typeof ctx.on !== 'function') {
      throw new TypeError('runtime guard install(ctx) requires a cordis-like ctx with ctx.on(event, listener, options)')
    }
    if (activeDisposer) throw new Error('runtime guard is already installed; call the previous disposer before reinstalling')
    const settings = installOpts && typeof installOpts === 'object' ? installOpts : {}
    const prepend = settings.prepend !== false
    const observeSessionDisposal = settings.observeSessionDisposal !== false
    const clearOnDispose = settings.clearSessionsOnDispose !== false
    let installed = true

    // 与真实 cordis waterfall 契约一致：listener(exec, next)，允许时调用 next() 把决策权交回链上。
    const listener = async function runtimeGuardPreExecute(exec, next) {
      if (!installed) return next()
      if (typeof next !== 'function') {
        throw new TypeError('runtime guard: tools/pre-execute listener requires next()')
      }
      const sid = sessionIdOf(exec)
      if (!sid && policy.onlyAfterUntrustedSkill) return next()
      const toolName = String(exec?.name ?? '')
      const args = exec?.arguments
      let result
      try {
        result = assess(toolName, args, sid)
      } catch (error) {
        stats.errors += 1
        const message = String(error?.message ?? error)
        emitAudit({
          event: 'runtime_guard_error',
          type: 'error',
          phase: 'assess',
          sessionId: sid,
          toolName,
          message,
        })
        warn(`[dsh-skill-router] runtime guard evaluation failed for tool "${toolName}": ${message}`)
        if (policy.failClosed) {
          return {
            kind: 'deny',
            reason: `${policy.reasonPrefix}: evaluation failed for tool "${toolName}" (failClosed policy); the tool body was not executed.`,
          }
        }
        return next()
      }

      stats.assessments += 1
      if (result.guarded) stats.guardActive += 1
      if (result.action === 'allow') {
        stats.allows += 1
        return next()
      }

      stats.triggered += 1
      // 先走下游策略：更强的下游 deny/cancel/ask 优先，绝不被本护栏覆盖成 allow。
      const downstream = await next()
      let effective = result.action
      let superseded = false
      if (downstream && downstream.kind !== 'allow') {
        effective = downstream.kind
        superseded = downstream.kind !== result.action || downstream.reason !== result.reason
        if (superseded) stats.superseded += 1
      }
      if (effective === 'deny') stats.denies += 1
      else if (effective === 'ask') stats.asks += 1

      const decision = superseded ? downstream : result.decision
      const auditEntry = {
        event: 'runtime_guard_decision',
        type: 'decision',
        sessionId: sid,
        toolName,
        callId: typeof exec?.callId === 'string' ? exec.callId : null,
        action: effective,
        policyAction: result.action,
        superseded,
        reason: typeof decision?.reason === 'string' ? decision.reason : result.reason,
        riskCategories: result.riskCategories,
        findingIds: result.findingIds,
        scanVerdict: result.scanVerdict,
        riskScore: result.riskScore,
        untrustedSkills: result.untrustedSkills,
      }
      emitAudit(auditEntry)
      recordRecent({
        ts: new Date().toISOString(),
        sessionId: sid,
        toolName,
        callId: auditEntry.callId,
        action: effective,
        policyAction: result.action,
        riskCategories: result.riskCategories,
        findingIds: result.findingIds,
        untrustedSkills: result.untrustedSkills,
      })
      return decision
    }

    const disposeHook = ctx.on(HOST_HOOK_EVENT, listener, { prepend })
    if (typeof disposeHook !== 'function') {
      throw new TypeError('runtime guard: ctx.on("tools/pre-execute", ...) did not return a disposer')
    }
    let disposeSessionHook = null
    if (observeSessionDisposal) {
      try {
        const d = ctx.on(SESSION_DISPOSED_EVENT, session => {
          const sid = sessionIdOf(session?.id ?? session)
          if (sid) resetSession(sid)
        })
        if (typeof d === 'function') disposeSessionHook = d
      } catch (error) {
        warn(`[dsh-skill-router] runtime guard could not observe session/disposed: ${String(error?.message ?? error)}`)
      }
    }

    emitAudit({
      event: 'runtime_guard_installed',
      type: 'installed',
      hookEvent: HOST_HOOK_EVENT,
      prepend,
      observeSessionDisposal: Boolean(disposeSessionHook),
    })

    const dispose = () => {
      if (!installed) return false
      installed = false
      activeDisposer = null
      let removed = false
      try {
        removed = disposeHook() !== false
      } catch (error) {
        warn(`[dsh-skill-router] runtime guard hook disposer failed: ${String(error?.message ?? error)}`)
      }
      if (disposeSessionHook) {
        try { disposeSessionHook() } catch (error) {
          warn(`[dsh-skill-router] runtime guard session disposer failed: ${String(error?.message ?? error)}`)
        }
      }
      if (clearOnDispose) {
        sessions.clear()
        recent.length = 0
      }
      emitAudit({ event: 'runtime_guard_disposed', type: 'disposed', hookEvent: HOST_HOOK_EVENT })
      return removed
    }
    activeDisposer = dispose
    return dispose
  }

  return {
    noteSkillLoaded,
    noteSkillUnloaded,
    assess,
    install,
    snapshot,
    resetSession,
    clearSessions,
    setPolicy,
    getPolicy: () => clonePolicy(policy),
    isInstalled: () => Boolean(activeDisposer),
  }
}

export default createRuntimeGuard
