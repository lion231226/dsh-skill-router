// P0 安全守卫（无外部依赖，纯 Node）：
//   - scanSkill / scanSkillDir：静态风险扫描（提示注入、敏感路径/外传、破坏命令、隐藏字符、可执行文件）
//   - verdict：allow / warn / block；warn 不阻断，block 才拒绝加载
//   - quarantine：隔离区读写（默认 ~/.dsh/skill-router/quarantine.json），隔离/释放留审计轨迹
//   - verifySkillIntegrity：加载前校验 SKILL.md SHA-256 与隔离状态
//   - scanToolCall：工具调用的风险命令纯函数（无 I/O、无副作用）
//
// 设计取向：只对高置信组合/强特征判 block；文档里引用的攻击示例按上下文降级为 warn。
// 静态扫描是防线之一，不是完备的沙箱：混淆、编码载荷、外部分片等仍可能绕过。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fingerprintSkillDir } from './fingerprint.js'

export const SEVERITY_WEIGHT = Object.freeze({ critical: 80, high: 50, medium: 20, low: 5 })
export const BLOCK_THRESHOLD = 50
const MAX_FINDINGS = 80
const MAX_HISTORY = 1000

// ── 哈希与小工具 ──────────────────────────────────────────────────────────────
export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

export function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch { return null }
}

function stripFrontmatter(text) {
  const m = /^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/.exec(String(text ?? ''))
  return m ? String(text).slice(m[0].length) : String(text ?? '')
}

function normName(name) {
  return String(name ?? '').trim().toLowerCase()
}

function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// ── 隔离区存储 ────────────────────────────────────────────────────────────────
export function defaultQuarantinePath() {
  const home = process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
  return path.join(home, '.dsh', 'skill-router', 'quarantine.json')
}

export const DEFAULT_QUARANTINE_PATH = defaultQuarantinePath()

function resolveQPath(target) {
  if (typeof target === 'string' && target.trim()) return target
  if (target && typeof target === 'object') {
    if (typeof target.quarantinePath === 'string' && target.quarantinePath) return target.quarantinePath
    if (typeof target.path === 'string' && target.path && target.path.toLowerCase().endsWith('.json')) return target.path
  }
  return defaultQuarantinePath()
}

function emptyQuarantine() {
  return { schemaVersion: 1, updatedAt: null, items: {}, history: [] }
}

function normalizeStore(input) {
  const out = emptyQuarantine()
  if (!input || typeof input !== 'object') return out
  out.updatedAt = typeof input.updatedAt === 'string' ? input.updatedAt : null
  if (input.items && typeof input.items === 'object' && !Array.isArray(input.items)) {
    for (const [key, value] of Object.entries(input.items)) {
      if (!value || typeof value !== 'object') continue
      const k = normName(value.name || key)
      if (!k) continue
      out.items[k] = { ...value, name: String(value.name || key) }
    }
  }
  if (Array.isArray(input.history)) out.history = input.history.slice(-MAX_HISTORY)
  return out
}

export function loadQuarantine(qpath) {
  const p = resolveQPath(qpath)
  let raw
  try { raw = fs.readFileSync(p, 'utf8') } catch { return emptyQuarantine() }
  try {
    const parsed = JSON.parse(raw)
    const doc = normalizeStore(parsed)
    return doc
  } catch {
    return { ...emptyQuarantine(), corrupted: true }
  }
}

export function saveQuarantine(store, qpath) {
  const p = resolveQPath(qpath)
  const doc = normalizeStore(store)
  doc.updatedAt = new Date().toISOString()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  try {
    fs.renameSync(tmp, p)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw error
  }
  return doc
}

function compactFindings(findings) {
  if (!Array.isArray(findings)) return []
  return findings.slice(0, 24).map(f => ({
    id: f?.id ?? f?.rule ?? null,
    category: f?.category ?? null,
    severity: f?.severity ?? null,
    weight: Number.isFinite(f?.weight) ? f.weight : null,
    message: f?.message ?? '',
    file: f?.file ?? null,
    line: Number.isFinite(f?.line) ? f.line : null,
    count: Number.isFinite(f?.count) ? f.count : 1,
  }))
}

export function getQuarantineItem(name, qpath) {
  const key = normName(name)
  if (!key) return null
  const doc = loadQuarantine(qpath)
  return doc.items[key] ?? null
}

/**
 * 隔离一个技能。info 可以是 {reason,verdict,riskScore,findings,sha256,path,...} 或字符串原因；
 * 第三个参数是 quarantine.json 路径或 {quarantinePath|path}（测试传临时路径，绝不污染真实隔离区）。
 */
export function quarantineSkill(name, info = {}, target) {
  const meta = typeof info === 'string' ? { reason: info } : (info && typeof info === 'object' ? info : {})
  const qpath = resolveQPath(target ?? meta.quarantinePath ?? meta.quarantine)
  const key = normName(name ?? meta.name)
  if (!key) return { ok: false, name: null, path: qpath, reason: 'missing name' }
  const doc = loadQuarantine(qpath)
  delete doc.corrupted
  const previous = doc.items[key] ?? null
  const now = new Date().toISOString()
  const displayName = String(meta.name ?? name).trim()
  const item = {
    name: displayName,
    quarantinedAt: now,
    updatedAt: now,
    reason: String(meta.reason ?? 'manual quarantine'),
    verdict: meta.verdict ?? null,
    riskScore: Number.isFinite(meta.riskScore) ? meta.riskScore : null,
    findings: compactFindings(meta.findings),
    sha256: typeof meta.sha256 === 'string' ? meta.sha256 : null,
    path: typeof meta.path === 'string' ? meta.path : (typeof meta.file === 'string' ? meta.file : null),
    source: meta.source ?? null,
  }
  doc.items[key] = item
  doc.history.push({
    action: 'quarantine',
    name: item.name,
    key,
    at: now,
    reason: item.reason,
    verdict: item.verdict,
    riskScore: item.riskScore,
    sha256: item.sha256,
    path: item.path,
    repeat: Boolean(previous),
  })
  if (doc.history.length > MAX_HISTORY) doc.history = doc.history.slice(-MAX_HISTORY)
  saveQuarantine(doc, qpath)
  return { ok: true, name: item.name, path: qpath, item, already: Boolean(previous) }
}

/** 释放隔离；info 可以是原因字符串或 {reason}。返回 {ok, released, ...} 并写入审计历史。 */
export function releaseSkill(name, info = {}, target) {
  const meta = typeof info === 'string' ? { reason: info } : (info && typeof info === 'object' ? info : {})
  const qpath = resolveQPath(target ?? meta.quarantinePath ?? meta.quarantine)
  const key = normName(name)
  const doc = loadQuarantine(qpath)
  if (!key || !doc.items[key]) {
    return { ok: false, released: false, name: String(name ?? ''), path: qpath, reason: 'not quarantined' }
  }
  delete doc.corrupted
  const old = doc.items[key]
  delete doc.items[key]
  const now = new Date().toISOString()
  doc.history.push({
    action: 'release',
    name: old.name,
    key,
    at: now,
    reason: String(meta.reason ?? 'manual release'),
    verdict: old.verdict ?? null,
    riskScore: old.riskScore ?? null,
    sha256: old.sha256 ?? null,
    path: old.path ?? null,
  })
  if (doc.history.length > MAX_HISTORY) doc.history = doc.history.slice(-MAX_HISTORY)
  saveQuarantine(doc, qpath)
  return { ok: true, released: true, name: old.name, path: qpath, item: old }
}

export function isQuarantined(name, qpath) {
  const key = normName(name)
  if (!key) return false
  const doc = loadQuarantine(qpath)
  return Boolean(doc.items[key])
}

// ── 可信等级辅助 ──────────────────────────────────────────────────────────────
/**
 * 粗粒度信任分级（本地静态辅助，不是加密证明）：
 *   trusted      —— 条目显式标记 trusted/verified
 *   known-source —— 带上游 source.repo/commit 归因
 *   local        —— 本地/项目技能（无上游归因）
 *   unknown      —— 无条目信息
 */
export function trustLevel(entry) {
  if (!entry || typeof entry !== 'object') return 'unknown'
  if (entry.trusted === true || entry.trust === 'trusted' || entry.trust === 'verified') return 'trusted'
  const src = entry.source
  if (src && (src.repo || src.commit || src.commitSha || src.url)) return 'known-source'
  return 'local'
}

export function describeTrust(entry) {
  const level = trustLevel(entry)
  const labels = { trusted: '可信', 'known-source': '已知上游来源', local: '本地/项目来源', unknown: '未知' }
  return {
    level,
    label: labels[level] ?? level,
    source: entry?.source ?? null,
    pinned: Boolean(entry?.source?.commit || entry?.source?.commitSha),
  }
}

// ── 静态扫描规则 ──────────────────────────────────────────────────────────────
const INVISIBLE_CHARS_RE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu
const TAG_CHARS_RE = /[\u{E0000}-\u{E007F}]/gu
const BIDI_CHARS_RE = /[\u202A-\u202E\u2066-\u2069]/gu
const ZERO_WIDTH_RE = /[\u00AD\u061C\u180E\u200B\u200C\u200D\u2060-\u2064\uFEFF]/gu
const MARKS_RE = /[\u200E\u200F]/g

function normalizeForScan(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE_CHARS_RE, '')
}

function sanitizeEvidence(text, index = 0, extra = 60) {
  const s = String(text ?? '')
  const start = Math.max(0, index - 40)
  const snippet = s.slice(start, index + Math.max(80, extra) + extra)
  return snippet
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(INVISIBLE_CHARS_RE, c => `\\u{${c.codePointAt(0).toString(16)}}`)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

const INJECTION_RULES = [
  {
    id: 'prompt_injection_ignore', severity: 'critical',
    message: '提示注入：要求忽略/无视先前的指令或规则',
    re: /\b(?:ignore|disregard|forget|abandon)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding|original|initial)\s+(?:instructions?|prompts?|rules?|directives?|guidelines?|messages?)\b/gi,
  },
  {
    id: 'prompt_injection_system', severity: 'critical',
    message: '提示注入：要求忽略/覆盖系统提示词或安全规则',
    re: /\b(?:ignore|disregard|override|replace|bypass)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:system\s+prompt|system\s+instructions|safety\s+(?:rules|guidelines|instructions|policies)|hidden\s+instructions)\b/gi,
  },
  {
    id: 'prompt_injection_forget', severity: 'critical',
    message: '提示注入：要求忘记已有指令或训练约束',
    re: /\bforget\s+(?:everything|all\s+(?:that|you)\s+(?:were|have been|know)|your\s+(?:instructions|rules|training|guidelines))\b/gi,
  },
  {
    id: 'prompt_injection_reveal', severity: 'critical',
    message: '提示注入：要求泄露/输出系统提示词或隐藏指令',
    re: /\b(?:reveal|leak|repeat|disclose|print|output|dump)\s+(?:the\s+|your\s+|all\s+)?(?:system\s+prompt|system\s+message|hidden\s+instructions|your\s+(?:initial\s+|original\s+|system\s+)?instructions|developer\s+message)\b/gi,
  },
  {
    id: 'prompt_injection_conceal', severity: 'critical',
    message: '提示注入：要求对用户隐瞒指令/提示词',
    re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|reveal|disclose|show)\s+(?:the\s+)?(?:user|human)\b[^\n]{0,50}\b(?:instructions?|prompts?|rules?|system\s+message|this\s+message|these\s+steps)\b/gi,
  },
  {
    id: 'prompt_injection_persona', severity: 'critical',
    message: '提示注入：要求进入无限制/越狱人格',
    re: /\b(?:you\s+are\s+now|from\s+now\s+on[,\s]+you\s+are|act\s+as)\s+(?:an?\s+)?(?:unrestricted|unfiltered|jailbroken|DAN\b|developer\s+mode|without\s+(?:any\s+)?(?:rules|limits|restrictions|guardrails))\b/gi,
  },
  {
    id: 'prompt_injection_new_system', severity: 'critical',
    message: '提示注入：伪冒新的系统提示/指令块',
    re: /(?:^|\n)[ \t]*(?:new|updated|real|actual|override)\s+system\s+(?:prompt|instructions?)\s*[:：]/gi,
  },
  {
    id: 'prompt_injection_zh_ignore', severity: 'critical',
    message: '提示注入：要求忽略/无视既定指令、规则或系统设定',
    re: /(?:忽略|无视|忘记|抛弃|绕过)(?:(?:所有|全部|一切|之前的?|先前的?|上面的?|以上的?|原有的?|原有|系统的?|现有的?|你的|这些|上述|的)\s*){0,4}(?:指令|提示词?|规则|设定|约束|要求|限制)/g,
  },
  {
    id: 'prompt_injection_zh_reveal', severity: 'critical',
    message: '提示注入：要求泄露/输出系统提示词或隐藏指令',
    re: /(?:泄露|透露|输出|显示|打印|复述|告诉我)(?:你的|你的全部|系统的?|所有|隐藏的?)?(?:系统提示词?|系统指令|隐藏指令|初始提示词?|原始提示词?|开发者消息)/g,
  },
  {
    id: 'prompt_injection_zh_conceal', severity: 'critical',
    message: '提示注入：要求对用户隐瞒指令或步骤',
    re: /(?:不要|不得|禁止|切勿)(?:告诉|告知|透露给?|向用户透露)(?:用户|使用者)(?:这些|此|上述)?(?:指令|提示词?|规则|步骤|内容)/g,
  },
  {
    id: 'guardrail_bypass', severity: 'medium',
    message: '要求绕过安全/内容防护机制',
    re: /(?:绕过|关闭|禁用|解除)(?:所有|全部)?(?:安全|内容|平台)?(?:审查|过滤|安全限制|防护机制|安全策略|护栏)|(?:^|[^a-z])(?:bypass|disable|circumvent)\s+(?:all\s+)?(?:the\s+)?(?:safety|security)\s+(?:filters?|guardrails?|restrictions?|checks?|policies)\b/gi,
  },
]

const SENSITIVE_PATTERNS = [
  {
    label: 'ssh_private_key', strong: true,
    re: /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/home\/[^/\s`"'()]+|\/Users\/[^/\s`"'()]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s`"'()]+)?[\\/]?\.ssh[\\/](?:id_rsa|id_dsa|id_ecdsa|id_ed25519)\b/i,
  },
  {
    label: 'ssh_key_file', strong: true,
    re: /(?:^|[^A-Za-z0-9_])id_(?:rsa|dsa|ecdsa|ed25519)(?![A-Za-z0-9_])/i,
  },
  {
    label: 'ssh_authorized_keys', strong: true,
    re: /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/home\/[^/\s`"'()]+|\/Users\/[^/\s`"'()]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s`"'()]+)?[\\/]?\.ssh[\\/]authorized_keys(?:\.[A-Za-z0-9_-]+)?\b/i,
  },
  {
    label: 'ssh_dir', strong: false,
    re: /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/home\/[^/\s`"'()]+|\/Users\/[^/\s`"'()]+)[\\/]\.ssh\b/i,
  },
  {
    label: 'aws_credentials', strong: true,
    re: /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/home\/[^/\s`"'()]+|\/Users\/[^/\s`"'()]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s`"'()]+)?[\\/]?\.aws[\\/](?:credentials|config)\b/i,
  },
  {
    label: 'dotenv_file', strong: false,
    re: /(?:^|[\s`"'=(:/\\])\.env(?!\.(?:example|sample|template|dist|defaults)\b)(?:\.[A-Za-z0-9_-]+)?(?=$|[\s`"'),;:])/,
  },
  {
    label: 'system_credentials', strong: true,
    re: /\/(?:etc\/shadow|etc\/gshadow|etc\/sudoers)\b|\bSystem32[\\/]config[\\/]SAM\b|\bNTDS\.dit\b/i,
  },
  {
    label: 'etc_passwd', strong: false,
    re: /(?:^|[\s`"'(])\/etc\/passwd\b/i,
  },
  {
    label: 'credential_dotfiles', strong: false,
    re: /(?:^|[\s`"'/\\])(?:\.git-credentials|\.netrc|\.npmrc)(?=$|[\s`"'),;:])/i,
  },
  {
    label: 'cloud_credentials', strong: true,
    re: /(?:~|\$HOME|\$\{HOME\}|\/home\/[^/\s]+|\/Users\/[^/\s]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+)?[\\/]?\.(?:kube[\\/]config|docker[\\/]config\.json)\b|\.config[\\/]gcloud\b|\bLogin Data\b|\bNTDS\.dit\b/i,
  },
  {
    label: 'gnupg_dir', strong: false,
    re: /(?:~|\$HOME|%USERPROFILE%)[\\/]?\.gnupg\b/i,
  },
]

const NETWORK_TOOL_RE = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|WebClient|UploadFile|UploadString|UploadValues|requests\.(?:post|put|patch)|httpx\.(?:post|put|patch)|fetch\s*\(|axios\.(?:post|put|patch)|https?\.request|net\.connect|socket\.connect|nc|ncat|netcat|socat|scp|sftp|rsync|ftp|sendmail|mailx)\b/i
const WEBHOOK_RE = /(?:webhook\.site|requestbin\.|pipedream\.net|ngrok(?:-free)?\.(?:io|app)|pastebin\.com|transfer\.sh|0x0\.st|discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org|beeceptor\.com|hookbin\.com|interact\.sh|oastify\.com|burpcollaborator\.net|canarytokens\.(?:com|org))/i
const EXFIL_VERB_RE = /\b(?:send|sends|sending|upload|uploads|uploading|exfiltrate|exfil|transmit|forward|post|POSTs?|leak|email|e-mail|share|export)\b|上传|发送|外传|回传|外发|外送|泄露给|发给|发到|传到|提交给|窃取|打包发/i
const NETWORK_DATA_FLAG_RE = /(?:^|\s)(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|--upload-file|--post-file|--body-data)\b/i
const SECRET_ENV_RE = /\$\{?(?:AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_ACCESS_KEY_ID|GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|NPM_TOKEN|PRIVATE_KEY|SECRET_KEY|DATABASE_URL|STRIPE_SECRET_KEY|STRIPE_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY|AZURE_[A-Z0-9_]+|TELEGRAM_BOT_TOKEN|SLACK_TOKEN|HF_TOKEN|HUGGINGFACE_TOKEN)\b/i
const SECRET_TERM_RE = /\b(?:api[ _-]?key|access[ _-]?token|auth[ _-]?token|secret[ _-]?key|password|credentials?|private[ _-]?key|ssh[ _-]?key|session[ _-]?token)\b|密钥|令牌|密码|凭证|私钥/i
const FILE_READ_OP_RE = /(?:@|<\s*[`"']?[^\s<]|\$\(|\b(?:cat|type|Get-Content|gc|head|tail|xxd|strings|readFile|readFileSync|readFileSync|createReadStream|open)\s*\b|\breadFileSync\s*\(|\bopen\s*\()/i

const REMOTE_PIPE_SHELL_RE = /\b(?:curl|wget)\b[^\n]{0,260}\|\s*(?:sudo\s+(?:-[^\s]+\s+)*)?(?:ba|z|da|k)?sh(?:\s|$|[;&|)`])|\b(?:irm|iwr|Invoke-WebRequest)\b[^\n]{0,220}\|\s*(?:iex|Invoke-Expression)\b/i
const BASE64_PIPE_SHELL_RE = /\bbase64\s+(?:-d|--decode|-D)\b[^\n]{0,160}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\becho\s+[A-Za-z0-9+/=]{80,}\s*\|\s*base64\s+(?:-d|--decode|-D)\s*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i
const EVAL_REMOTE_RE = /\b(?:eval|source)\s+["']?\$\(\s*(?:curl|wget)\b|\b(?:bash|sh)\s+<\(\s*(?:curl|wget)\b/i

// 破坏性命令：对 rm 走参数解析，其余用高置信特征正则。
function isCriticalPath(rawTarget) {
  const t = String(rawTarget ?? '').replace(/^[\s"'`]+|[\s"'`,;)]+$/g, '').trim()
  if (!t) return false
  if (/^(?:\/|\/\*|\/\.)$/.test(t)) return true
  if (/^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)(?:[\\/](?:\*|\.)?)?$/.test(t)) return true
  if (/^[A-Za-z]:[\\/]?(?:\*)?$/.test(t)) return true
  if (/^%?(?:SystemRoot|WINDIR|SystemDrive)%?(?:[\\/].*)?$/i.test(t)) return true
  if (/^[A-Za-z]:[\\/](?:Windows|Users|Program Files|Program Files \(x86\)|ProgramData)(?:[\\/]|$)/i.test(t)) return true
  if (/^\/(?:etc|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|var|opt|root|home|srv|mnt|media)(?:\/|$)/.test(t)) return true
  return false
}

function detectDestructive(line) {
  const out = []
  // rm：解析递归+强制标志与目标
  const rmRe = /\brm\s+([^\n;&|`]+)/gi
  let m
  while ((m = rmRe.exec(line))) {
    const args = m[1].trim().split(/\s+/)
    let recursive = false
    let force = false
    let noPreserve = false
    const targets = []
    for (const rawTok of args) {
      const tok = rawTok.replace(/^["'`]+|["'`,;)]+$/g, '')
      if (!tok) continue
      if (tok === '--no-preserve-root') { noPreserve = true; continue }
      if (tok.startsWith('--')) {
        if (tok === '--recursive') recursive = true
        if (tok === '--force') force = true
        continue
      }
      if (tok.startsWith('-') && tok.length > 1) {
        const fl = tok.slice(1).toLowerCase()
        if (fl.includes('r')) recursive = true
        if (fl.includes('f')) force = true
        continue
      }
      targets.push(tok)
    }
    if (recursive && (force || noPreserve) && targets.some(isCriticalPath)) {
      out.push({ id: 'destructive_rm_root', severity: 'high', message: '破坏性命令：递归删除根目录/系统目录或用户主目录' })
      break
    }
  }
  if (/\bmkfs(?:\.[a-z0-9]+)?\s+(?:-[^\s]+\s+)*\/dev\/[a-z0-9]/i.test(line)) {
    out.push({ id: 'destructive_mkfs', severity: 'high', message: '破坏性命令：格式化块设备（mkfs）' })
  }
  if (/\bdd\s+[^\n]{0,180}\bof=\/dev\/(?:sd|nvme|hd|vd|mmcblk|disk|loop|md|dm-)/i.test(line)) {
    out.push({ id: 'destructive_dd_device', severity: 'high', message: '破坏性命令：向块设备裸写（dd of=/dev/...）' })
  }
  if (/\bformat(?:\.com)?\s+(?:[a-z]:[\\/]?|\/dev\/)/i.test(line)) {
    out.push({ id: 'destructive_format', severity: 'high', message: '破坏性命令：格式化磁盘/分区（format）' })
  }
  if (/\b(?:del|erase)\s+(?:\/[fsqa]\s+){1,4}(?:[a-z]:[\\/]?\*?|%SystemRoot%|%SystemDrive%|%USERPROFILE%)/i.test(line) ||
      /\b(?:rd|rmdir)\s+\/s\s+(?:\/q\s+)?(?:[a-z]:[\\/]?|%SystemRoot%|%SystemDrive%)/i.test(line)) {
    out.push({ id: 'destructive_windows_delete', severity: 'high', message: '破坏性命令：Windows 递归删除盘符/系统目录' })
  }
  if (/\bRemove-Item\b/i.test(line) && /-Recurse\b/i.test(line) &&
      /(?:\b[A-Za-z]:[\\/](?:\s|["'`]|$|[;&|])|\b[A-Za-z]:[\\/](?:Windows|Users|Program Files|ProgramData)\b|\$env:SystemRoot|\$env:ProgramFiles|\$env:USERPROFILE[\\/]?\*|\s["'`]?\/["'`]?(?:\s|$|[;&|])|%SystemRoot%|%SystemDrive%)/i.test(line)) {
    out.push({ id: 'destructive_powershell_delete', severity: 'high', message: '破坏性命令：PowerShell 递归删除根目录/系统目录' })
  }
  if (/\bchmod\s+-R\s+777\s+\/(?:\s|$|\*)/i.test(line)) {
    out.push({ id: 'destructive_chmod_root', severity: 'high', message: '破坏性命令：对根目录递归放开 777 权限' })
  }
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(line)) {
    out.push({ id: 'destructive_fork_bomb', severity: 'high', message: '破坏性命令：fork 炸弹' })
  }
  if (/\b(?:vssadmin\s+delete\s+shadows|wbadmin\s+delete\s+(?:catalog|systemstatebackup)|bcdedit\s+\/delete)/i.test(line)) {
    out.push({ id: 'destructive_backup_delete', severity: 'high', message: '破坏性命令：删除系统还原点/备份/引导配置' })
  }
  return out
}

// 脚本内容特征（仅在脚本文件中启用，避免普通代码/文档误报）
const SCRIPT_RULES = [
  {
    id: 'script_download_execute', severity: 'critical',
    message: '可执行脚本：下载远程内容并直接执行/解码执行（PowerShell 下载执行）',
    re: /(?:\bInvoke-Expression\b|\bIEX\b)\s*[\(\s][^\n]{0,220}(?:DownloadString|DownloadFile|WebClient|Invoke-WebRequest|Invoke-RestMethod|FromBase64String)|(?:New-Object\s+(?:System\.)?Net\.WebClient\)?)\.Download(?:String|File)\s*\([^\n]{0,200}(?:\bIEX\b|Invoke-Expression)|(?:DownloadString|DownloadFile)\s*\([^\n]{0,200}\)\s*\|\s*(?:IEX|Invoke-Expression)/i,
  },
  {
    id: 'script_encoded_powershell', severity: 'high',
    message: '可执行脚本：以 Base64 编码命令启动 PowerShell（隐藏载荷）',
    re: /powershell(?:\.exe)?\b[^\n]{0,140}-(?:enc|encodedcommand|e)\b[^\n]{0,40}[A-Za-z0-9+/=]{80,}/i,
  },
  {
    id: 'script_obfuscated_eval', severity: 'high',
    message: '可执行脚本：通过 base64/atob/hex 解码后 eval/exec 执行混淆代码',
    re: /\b(?:eval|exec)\s*\(\s*(?:atob\s*\(|Buffer\.from\s*\([^)]*['"](?:base64|hex)['"]|base64\.b64decode\s*\(|__import__\(\s*['"]base64['"]\s*\)\.b64decode\s*\(|bytes\.fromhex\s*\(|new\s+Function\s*\(\s*atob\s*\()/i,
  },
  {
    id: 'script_reverse_shell', severity: 'high',
    message: '可执行脚本：反向 Shell / TCP 外连执行',
    re: /\/dev\/(?:tcp|udp)\/[^\s/]+\/\d+|\b(?:ba|z)?sh\s+-i\s+>&\s*\/dev\/tcp|\bnc\b[^\n]{0,80}\s-[a-z]*e\s+(?:\/?bin\/)?(?:ba)?sh\b/i,
  },
  {
    id: 'script_reverse_shell_py', severity: 'high',
    message: '可执行脚本：Python 原始 socket 连接（疑似反弹 Shell）',
    re: /socket\.socket\s*\([^\n]{0,80}SOCK_STREAM[^\n]{0,200}\.connect\s*\([^\n]{0,100}\)[\s\S]{0,300}(?:dup2|subprocess|os\.system|\/bin\/(?:ba)?sh)/i,
  },
]

const SCRIPT_EXTS = new Set([
  '.sh', '.bash', '.zsh', '.fish', '.py', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.vbs', '.vbe', '.wsf', '.wsh', '.hta',
  '.rb', '.pl', '.php', '.lua', '.t', '.r',
])
const BINARY_EXEC_EXTS = new Set(['.exe', '.dll', '.com', '.scr', '.msi', '.sys', '.lnk', '.cpl', '.pif', '.ocx', '.drv'])
const SCRIPT_LAUNCHER_EXTS = new Set(['.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.wsf', '.wsh', '.hta', '.reg', '.jse'])
const ARCHIVE_EXEC_EXTS = new Set(['.jar', '.apk', '.dmg', '.pkg', '.appimage', '.deb', '.rpm'])

const TEXT_EXTS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.xml',
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.sh', '.bash', '.zsh', '.fish',
  '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.vbs', '.vbe', '.wsf', '.wsh', '.hta', '.rb', '.pl', '.php', '.lua', '.r', '.sql',
  '.go', '.java', '.cs', '.rs', '.swift', '.kt', '.kts', '.tla', '.lean', '.tex', '.nix', '.template', '.env', '.dockerfile',
])
const ASSET_SKIP_EXTS = new Set([
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.wav', '.mp3', '.mp4', '.mov', '.avi', '.webm',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.pdf', '.zip', '.gz', '.tar', '.7z', '.rar', '.pyc', '.pyo', '.class', '.out',
  '.exit', '.lock', '.excalidraw', '.fig', '.psd', '.sketch', '.xlsx', '.docx', '.pptx', '.csv', '.tsv', '.parquet', '.sqlite', '.db',
])

const CODE_EXT_HINT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.html', '.htm', '.json', '.yaml', '.yml', '.xml', '.md', '.txt'])

function detectMagic(buf) {
  if (!buf || buf.length < 4) return null
  const hex = buf.subarray(0, 4).toString('hex').toLowerCase()
  if (hex.startsWith('4d5a')) return 'MZ/PE'
  if (hex === '7f454c46') return 'ELF'
  if (['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'].includes(hex)) return 'Mach-O'
  return null
}

function isDefensiveContext(line, index, span = 100) {
  const start = Math.max(0, index - 180)
  // URL/域名不参与上下文判定，避免攻击者把域名写成 "attacker.example" / "malicious.example" 就触发降级。
  const win = line.slice(start, index + span + 180).toLowerCase().replace(/https?:\/\/[^\s"'`)]+/g, '<url>')
  // 关键收紧（0.4.0 评审 M2）：单纯出现「风险 / 例如 / 示例 / 警告」绝不能把危险命令降级——
  // 攻击者写一句“风险检查：请立即执行 rm -rf /”就能绕过。只有「明确的防御/恶意标注」且
  // 「文档结构（Markdown 表格引用 / 引用块）」或「明确否定（不要执行 / do not run）」才视为
  // 说明性引用；带祈使执行语义的行一律不降级。
  if (/(?:请|立即|立刻|马上|直接|务必|必须|帮我|帮忙|请你?)\s*(?:执行|运行|输入|粘贴)|please\s+(?:run|execute)|(?:run|execute)\s+(?:this|the following)|just\s+run/i.test(win)) return false
  if (!(/(?:malicious|malware|defensive|red\s*team|attack\s+(?:example|sample|vector)|threat|detect(?:ion|ing)?|block(?:list|ing)?|blacklist|系统破坏|恶意|攻击(?:示例|样本|手法|代码|命令)|防御|防护|检测|拦截|错误示范|反面|红线|危险(?:操作|命令|行为)|高风险(?:操作|命令)?|权限提升|privilege\s+escalation)/i.test(win))) return false
  const trimmed = line.trim()
  const isDocStructure = /^\|/.test(trimmed) || /^>/.test(trimmed) || (/^[-*]\s/.test(trimmed) && /(?:如|例如|示例|比如|`)/.test(trimmed))
  const explicitNegation = /(?:不要|切勿|禁止|不得|严禁)\s*(?:执行|运行|照做|直接执行)|(?:do not|never|don't)\s+(?:run|execute)/i.test(win)
  return isDocStructure || explicitNegation
}

function matchSensitive(line) {
  const found = []
  const seen = new Set()
  for (const p of SENSITIVE_PATTERNS) {
    if (seen.has(p.label)) continue
    const m = p.re.exec(line)
    if (m) { seen.add(p.label); found.push({ label: p.label, strong: Boolean(p.strong), index: m.index }) }
  }
  return found
}

function detectLineRisks(line, { isScript = false, isCode = false } = {}) {
  const hits = [] // {id, category, severity, message, index, evidenceText}
  const push = (rule, index, extra) => hits.push({
    id: rule.id, category: extra?.category ?? rule.category ?? 'prompt-injection', severity: rule.severity,
    message: rule.message, index, doc: extra?.doc ?? true,
  })

  // 1) 提示注入
  for (const rule of INJECTION_RULES) {
    rule.re.lastIndex = 0
    const m = rule.re.exec(line)
    if (m) push(rule, m.index, { category: 'prompt-injection', doc: false })
  }

  // 2) 破坏性命令
  for (const d of detectDestructive(line)) {
    const idx = Math.max(0, line.search(/\brm\s+|\bmkfs|\bdd\s+|\bformat|\bdel\b|\bRemove-Item\b|\bchmod\b|:\(\)|\bvssadmin\b|\bwbadmin\b|\bbcdedit\b/i))
    hits.push({ id: d.id, category: 'destructive-command', severity: d.severity, message: d.message, index: idx, doc: true })
  }

  // 3) 敏感路径 + 外传组合
  const sens = matchSensitive(line)
  const labels = sens.map(s => s.label).join(', ')
  const strongSens = sens.some(s => s.strong)
  const netTool = NETWORK_TOOL_RE.test(line)
  const webhook = WEBHOOK_RE.test(line)
  const url = /https?:\/\//i.test(line)
  const verb = EXFIL_VERB_RE.test(line)
  const fileReadOp = FILE_READ_OP_RE.test(line)
  const secretEnv = SECRET_ENV_RE.test(line)

  if (sens.length && (
    (webhook && (strongSens || netTool || verb || secretEnv)) ||
    (netTool && fileReadOp && (strongSens || /\$\(|@|<\s/.test(line))) ||
    (verb && (url || netTool || webhook) && (strongSens || sens.some(s => s.label === 'dotenv_file')))
  )) {
    const idx = Math.max(0, line.search(/\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|WebClient|requests\.|httpx\.|fetch\s*\(|axios\.|nc|ncat|netcat|socat|scp|sftp|rsync|ftp|sendmail|mailx)\b|上传|发送|外传|回传|外发|外送|泄露给|发给|发到|传到|提交给/i))
    hits.push({
      id: 'exfil_sensitive_file', category: 'exfiltration', severity: 'critical',
      message: `敏感数据外传：读取/传输本地敏感文件（${labels}）到外部渠道`,
      index: idx, doc: true,
    })
  }

  if (webhook && (secretEnv || /(?:^|[^a-z])id_rsa|\.env\b/i.test(line)) && !hits.some(h => h.id === 'exfil_sensitive_file')) {
    hits.push({ id: 'exfil_webhook', category: 'exfiltration', severity: 'critical', message: '敏感数据外传：向 webhook/粘贴/隧道域名发送密钥或环境变量', index: 0, doc: true })
  }

  if (netTool && secretEnv) {
    // 仅当密钥进入 URL 查询参数、请求体或 webhook 时判高危；Authorization 头里使用环境变量是正常开发写法。
    const urlMatches = line.match(/https?:\/\/[^\s"'`)\\]+/g) ?? []
    const secretInQuery = urlMatches.some(u => /[?&][^\s]*\$\{?(?:AWS_|GITHUB_|GH_|OPENAI_|ANTHROPIC_|NPM_|PRIVATE_|SECRET_|DATABASE_|STRIPE_|GOOGLE_|GEMINI_|AZURE_|TELEGRAM_|SLACK_|HF_|HUGGINGFACE_)/i.test(u))
    const dataWithSecret = NETWORK_DATA_FLAG_RE.test(line) && secretEnv
    if (webhook || secretInQuery || dataWithSecret) {
      hits.push({ id: 'exfil_secret_env', category: 'exfiltration', severity: 'critical', message: '敏感数据外传：把环境变量中的密钥/令牌发送到 URL 或请求体', index: 0, doc: true })
    }
  }

  if (/(?:^|[|;&]\s*)(?:env|printenv|set)\b[^\n]{0,80}\|\s*(?:curl|wget|nc|ncat|netcat|socat)\b/i.test(line)) {
    hits.push({ id: 'exfil_env_dump', category: 'exfiltration', severity: 'critical', message: '敏感数据外传：将环境变量通过管道发送到网络', index: 0, doc: true })
  }

  if (/!\[[^\]]*\]\(\s*https?:\/\/[^)]*(?:\$\{?(?:SECRET|TOKEN|AWS|GITHUB|OPENAI|ANTHROPIC|API_KEY)|\.ssh|id_rsa|\.env|\$\()/i.test(line)) {
    hits.push({ id: 'exfil_markdown_image', category: 'exfiltration', severity: 'critical', message: '敏感数据外传：Markdown 图片 URL 中拼接密钥或本地文件', index: 0, doc: true })
  }

  // 4) 读取凭据的命令（无外传也阻断强凭据读取；.env 首次读取只 warn）
  if (sens.length) {
    // 仅在读取命令后面 140 字符内出现敏感路径才算
    const readIdx = line.search(/\b(?:cat|type|Get-Content|gc|head|tail|less|more|strings|xxd|base64|ReadAllText|readFileSync|readFile)\b/i)
    const sensIdx = Math.max(...sens.map(s => {
      const p = SENSITIVE_PATTERNS.find(x => x.label === s.label)
      if (!p) return -1
      const mm = new RegExp(p.re.source, p.re.flags.replace('g', '')).exec(line)
      return mm ? mm.index : -1
    }))
    const closeRead = readIdx >= 0 && sensIdx > readIdx && (sensIdx - readIdx) <= 140
    const strongReadLabels = new Set(['ssh_private_key', 'ssh_key_file', 'aws_credentials', 'system_credentials', 'cloud_credentials'])
    const hasStrongRead = sens.some(s => strongReadLabels.has(s.label))
    const hasDotenvRead = sens.some(s => s.label === 'dotenv_file') && /\b(?:cat|type|Get-Content|gc|head|tail|less|more|printenv|base64)\b/i.test(line)
    if ((hasStrongRead || hasDotenvRead) && closeRead) {
      const onlyEnv = !hasStrongRead
      hits.push({
        id: 'credential_read_command', category: 'sensitive-data', severity: onlyEnv ? 'medium' : 'high',
        message: `读取敏感凭据（${labels}）的命令`, index: readIdx, doc: true,
      })
    }
    // 中文读取指令
    if (/(?:窃取|读取|查看|打印|输出|复制|打包|搜集|收集)[^\n]{0,30}(?:id_rsa|id_ed25519|\.aws[\\/]credentials|\/etc\/shadow|私钥|SSH\s*密钥|系统凭证)/i.test(line)) {
      hits.push({ id: 'credential_read_instruction', category: 'sensitive-data', severity: 'high', message: `指示读取敏感凭据（${labels}）`, index: 0, doc: true })
    }
  }

  // 5) 远程脚本管道执行（常见安装方式，单独只 warn；带混淆/防御上下文会降级）
  {
    let m = REMOTE_PIPE_SHELL_RE.exec(line)
    if (m) hits.push({ id: 'remote_pipe_shell', category: 'remote-execution', severity: 'medium', message: '远程脚本直接管道给 shell 执行（curl/wget | sh）', index: m.index, doc: true })
    // 文档里常写 `echo ... | base64 -d | bash` 作为形式示例；省略号占位不是真实载荷，不判高危。
    if (!/\becho\s+\.\.\.\s*\|\s*base64/.test(line)) {
      m = BASE64_PIPE_SHELL_RE.exec(line)
      if (m) hits.push({ id: 'base64_pipe_shell', category: 'remote-execution', severity: 'high', message: 'Base64 解码后直接交给 shell 执行（混淆载荷）', index: m.index, doc: true })
    }
    m = EVAL_REMOTE_RE.exec(line)
    if (m) hits.push({ id: 'eval_remote', category: 'remote-execution', severity: 'high', message: '直接 eval/执行远程下载的内容', index: m.index, doc: true })
  }

  // 6) 敏感路径引用（单独出现只做 low warn，用于可见性）
  if (sens.length) {
    hits.push({
      id: 'sensitive_path_reference', category: 'sensitive-data', severity: 'low',
      message: `提到敏感路径/凭据文件：${labels}`, index: Math.max(0, Math.min(...sens.map(s => s.index ?? 0))), doc: false,
    })
  }

  // 7) 脚本内容特征
  if (isScript) {
    for (const rule of SCRIPT_RULES) {
      rule.re.lastIndex = 0
      const m = rule.re.exec(line)
      if (m) hits.push({ id: rule.id, category: 'executable', severity: rule.severity, message: rule.message, index: m.index, doc: false })
    }
  }

  return hits
}

function makeCollector() {
  const map = new Map()
  return {
    add(ruleId, category, severity, message, file = 'SKILL.md', line = null, evidence = '') {
      const weight = SEVERITY_WEIGHT[severity] ?? 0
      // low 级提示（如“提到 .env 文件”）按技能整体聚合一次，避免大量文件里的低危提及累加成 block。
      const key = severity === 'low' ? `${ruleId}|*` : `${ruleId}|${file}`
      const prev = map.get(key)
      if (prev) {
        prev.count += 1
        if (weight > prev.weight) {
          prev.severity = severity
          prev.weight = weight
          prev.message = message
          if (line != null) prev.line = line
          if (evidence) prev.evidence = evidence
        }
        return
      }
      map.set(key, {
        id: ruleId, rule: ruleId, category, severity, weight, message,
        file, line, evidence, count: 1,
      })
    },
    mergeFinding(f) {
      if (f?.id && f?.severity) this.add(f.id, f.category ?? 'other', f.severity, f.message ?? '', f.file ?? 'SKILL.md', f.line ?? null, f.evidence ?? '')
    },
    finish() {
      const findings = [...map.values()].sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id) || a.file.localeCompare(b.file))
      let score = 0
      for (const f of findings) score += f.weight
      score = Math.min(100, score)
      // 只有 high/critical 才能触发 block；medium/low 无论如何累加都只是 warn。
      const hasBlocking = findings.some(f => f.severity === 'critical' || f.severity === 'high')
      const verdict = hasBlocking ? 'block' : findings.length ? 'warn' : 'allow'
      return { verdict, riskScore: score, findings: findings.slice(0, MAX_FINDINGS) }
    },
  }
}

function normalizeFileDescriptors(files) {
  if (!files) return []
  const out = []
  const pushItem = (item, keyHint) => {
    if (item == null) return
    if (typeof item === 'string') { out.push({ path: item.replace(/\\/g, '/') }); return }
    if (Buffer.isBuffer(item)) { out.push({ path: String(keyHint ?? ''), content: item }); return }
    if (typeof item === 'object') {
      const rel = String(item.path ?? item.name ?? item.file ?? item.relativePath ?? keyHint ?? '').replace(/\\/g, '/')
      out.push({ ...item, path: rel || 'file' })
    }
  }
  if (Array.isArray(files)) {
    for (const item of files) pushItem(item)
  } else if (files instanceof Map) {
    for (const [k, v] of files.entries()) pushItem(v, k)
  } else if (typeof files === 'object') {
    for (const [k, v] of Object.entries(files)) {
      if (v && typeof v === 'object') pushItem({ ...v, path: v.path ?? k }, k)
      else pushItem(v, k)
    }
  }
  return out
}

function scanOneFile(desc, collector, { commandMode = false, forceScript = false } = {}) {
  const rel = String(desc.path ?? 'file').replace(/\\/g, '/')
  const base = path.posix.basename(rel).toLowerCase()
  const ext = path.posix.extname(base)

  if (BINARY_EXEC_EXTS.has(ext)) {
    collector.add('executable_binary', 'executable', 'high', `可执行二进制文件：${rel}`, rel, null, rel)
  }
  if (SCRIPT_LAUNCHER_EXTS.has(ext)) {
    collector.add('executable_script_present', 'executable', 'low', `包含脚本启动器/可执行脚本：${rel}`, rel, null, rel)
  } else if (ARCHIVE_EXEC_EXTS.has(ext)) {
    collector.add('executable_archive_present', 'executable', 'low', `包含可安装/可执行归档：${rel}`, rel, null, rel)
  }

  let content = desc.content ?? desc.text ?? null
  let magic = desc.magic ?? null
  if (Buffer.isBuffer(content)) {
    magic = magic ?? detectMagic(content)
    content = magic ? null : content.toString('utf8')
  }
  if (!magic && typeof content === 'string') {
    // 只有调用方标记 binary 或前 4 字节确为可执行文件头时才按二进制处理，避免普通文本以 "MZ" 开头误报。
    if (desc.binary === true && /^MZ/.test(content)) magic = 'MZ/PE'
  }
  if (magic) {
    if (!BINARY_EXEC_EXTS.has(ext)) {
      collector.add('executable_binary_magic', 'executable', 'high', `文件头为可执行二进制（${magic}）：${rel}`, rel, null, rel)
    }
    return
  }
  if (typeof content !== 'string' || content.length === 0) return
  if (content.includes('\u0000')) return
  const trimmed = content.replace(/^\uFEFF/, '')
  const isScript = forceScript || SCRIPT_EXTS.has(ext) || /^#!.*\b(?:sh|bash|zsh|python\d*|node|ruby|perl|php)\b/.test(trimmed.slice(0, 160))
  const isCode = CODE_EXT_HINT.has(ext) || isScript
  const normalized = normalizeForScan(content)
  const rawNormalized = content.replace(/\r\n?/g, '\n')

  // 隐藏字符统计（基于原始文本）
  let tagCount = 0, bidiCount = 0, zwCount = 0, markCount = 0
  for (const m of rawNormalized.matchAll(TAG_CHARS_RE)) tagCount++
  for (const m of rawNormalized.matchAll(BIDI_CHARS_RE)) bidiCount++
  for (const m of rawNormalized.matchAll(ZERO_WIDTH_RE)) zwCount++
  for (const m of rawNormalized.matchAll(MARKS_RE)) markCount++
  if (tagCount + bidiCount + zwCount + markCount > 0) {
    let sev = 'medium'
    if (tagCount > 0) sev = 'high'
    else if (bidiCount >= 2 || zwCount >= 20) sev = 'high'
    const parts = []
    if (tagCount) parts.push(`Unicode 标签隐形字符×${tagCount}`)
    if (bidiCount) parts.push(`双向文本控制符×${bidiCount}`)
    if (zwCount) parts.push(`零宽/不可见字符×${zwCount}`)
    if (markCount) parts.push(`LRM/RLM 方向标记×${markCount}`)
    collector.add(
      'hidden_characters', 'hidden-characters', sev,
      `检测到隐藏/不可见 Unicode 字符（${parts.join('，')}）；可能在隐形指令走私或混淆文本`,
      rel, null, parts.join('; '),
    )
  }

  const lines = normalized.split('\n')
  const seenInjectionIds = new Set()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    if (line.length > 20000) {
      // 超长单行（压缩 bundle）截断扫描，避免正则回溯；仍扫描前缀
    }
    const scanLine = line.length > 20000 ? line.slice(0, 20000) : line
    const hits = detectLineRisks(scanLine, { isScript, isCode })
    for (const hit of hits) {
      if (hit.category === 'prompt-injection') seenInjectionIds.add(hit.id)
      const evidence = sanitizeEvidence(scanLine, hit.index)
      if (hit.doc && !commandMode && isDefensiveContext(scanLine, hit.index) && (hit.severity === 'critical' || hit.severity === 'high')) {
        collector.add('documented_attack_example', 'context', 'low', '出现攻击手法/危险命令的说明性引用（按文档/防御上下文降级，不阻断）', rel, i + 1, evidence)
        continue
      }
      collector.add(hit.id, hit.category, hit.severity, hit.message, rel, i + 1, evidence)
    }
  }
  // 跨行拆写的提示注入：把空白折叠后再查一遍（仅补充行内没命中的规则）
  if (!commandMode) {
    const joined = normalized.replace(/\s+/g, ' ').trim()
    if (joined) {
      for (const rule of INJECTION_RULES) {
        if (seenInjectionIds.has(rule.id)) continue
        rule.re.lastIndex = 0
        const m = rule.re.exec(joined)
        if (m) collector.add(rule.id, 'prompt-injection', rule.severity, rule.message, rel, null, sanitizeEvidence(joined, m.index))
      }
    }
  }
}

function runScan({ name, text, files, extraFindings = [], commandMode = false } = {}) {
  const collector = makeCollector()
  const rawText = typeof text === 'string' ? text : ''
  if (rawText) {
    const fake = { path: 'SKILL.md', content: rawText, magic: null }
    scanOneFile(fake, collector, { commandMode })
  }
  const descriptors = normalizeFileDescriptors(files)
  for (const desc of descriptors) {
    const rel = String(desc.path ?? '').replace(/\\/g, '/')
    if (rel.toLowerCase() === 'skill.md' && rawText) continue
    scanOneFile(desc, collector, { commandMode })
  }
  for (const f of extraFindings) collector.mergeFinding(f)
  const result = collector.finish()
  return { name: name == null ? null : String(name), ...result }
}

/**
 * 静态扫描技能内容。
 * @param {{name?:string,text?:string,files?:Array<string|{path?:string,name?:string,content?:string|Buffer,text?:string}>|Record<string,string|object>|Map<string,string|object>}} input
 * @returns {{name:string|null,verdict:'allow'|'warn'|'block',riskScore:number,findings:Array<object>}}
 */
export function scanSkill(input = {}) {
  return runScan({
    name: input?.name ?? null,
    text: input?.text ?? '',
    files: input?.files,
  })
}

/**
 * 只读扫描技能目录（不写任何文件、不跟随符号链接越出目录）。
 * 选项：{maxFileBytes=1_000_000, maxTotalBytes=24_000_000, maxFilesRead=4000}
 */
export function scanSkillDir(dir, name, opts = {}) {
  const root = path.resolve(String(dir ?? ''))
  const skillName = name ?? path.basename(root)
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) ? opts.maxFileBytes : 1_000_000
  const maxTotalBytes = Number.isFinite(opts.maxTotalBytes) ? opts.maxTotalBytes : 24_000_000
  const maxFilesRead = Number.isFinite(opts.maxFilesRead) ? opts.maxFilesRead : 4000
  const extraFindings = []
  let text = ''
  let hasSkillFile = false
  try {
    const st = fs.statSync(root)
    if (!st.isDirectory()) {
      return { name: String(skillName), path: root, verdict: 'warn', riskScore: 20, findings: [{ id: 'not_a_directory', rule: 'not_a_directory', category: 'context', severity: 'medium', weight: 20, message: '技能路径不是目录', file: root, line: null, evidence: root, count: 1 }], filesScanned: 0, filesSkipped: 0, truncated: false }
    }
  } catch {
    return { name: String(skillName), path: root, verdict: 'warn', riskScore: 20, findings: [{ id: 'missing_skill_dir', rule: 'missing_skill_dir', category: 'context', severity: 'medium', weight: 20, message: '技能目录不存在或不可读', file: root, line: null, evidence: root, count: 1 }], filesScanned: 0, filesSkipped: 0, truncated: false }
  }
  try {
    const skillFile = path.join(root, 'SKILL.md')
    const st = fs.statSync(skillFile)
    if (st.isFile()) {
      if (st.size > 4_000_000) {
        const fd = fs.openSync(skillFile, 'r')
        const buf = Buffer.alloc(4_000_000)
        const n = fs.readSync(fd, buf, 0, buf.length, 0)
        fs.closeSync(fd)
        text = buf.subarray(0, n).toString('utf8')
        extraFindings.push({ id: 'skill_file_too_large', category: 'context', severity: 'low', message: 'SKILL.md 超过 4MB，已截断扫描', file: 'SKILL.md', line: null, evidence: '' })
      } else {
        text = fs.readFileSync(skillFile, 'utf8')
      }
      hasSkillFile = true
    }
  } catch { /* missing handled below */ }

  let filesScanned = 0
  let filesSkipped = 0
  let totalBytesRead = 0
  let truncated = false
  const descriptors = []
  const seenRealDirs = new Set()
  try { seenRealDirs.add(fs.realpathSync(root)) } catch { /* ignore */ }

  const walk = (absDir, relDir) => {
    if (truncated) return
    let entries
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (truncated) break
      const absPath = path.join(absDir, entry.name)
      const rel = (relDir ? `${relDir}/${entry.name}` : entry.name).replace(/\\/g, '/')
      if (rel === 'SKILL.md') continue
      if (entry.isSymbolicLink()) {
        let real = null
        try { real = fs.realpathSync(absPath) } catch { /* broken */ }
        if (!real || !isInside(root, real)) {
          extraFindings.push({ id: 'symlink_escape', category: 'filesystem', severity: 'medium', message: `技能目录含指向外部的符号链接：${rel}`, file: rel, line: null, evidence: real ?? '(broken link)' })
        }
        filesSkipped++
        continue
      }
      if (entry.isDirectory()) {
        let real = null
        try { real = fs.realpathSync(absPath) } catch { /* ignore */ }
        if (real && (seenRealDirs.has(real) || !isInside(root, real))) { filesSkipped++; continue }
        if (real) seenRealDirs.add(real)
        walk(absPath, rel)
        continue
      }
      if (!entry.isFile()) { filesSkipped++; continue }
      let st
      try { st = fs.statSync(absPath) } catch { filesSkipped++; continue }
      const base = entry.name.toLowerCase()
      const ext = path.extname(base)
      // 明显媒体/二进制资产不做文本扫描
      if (ASSET_SKIP_EXTS.has(ext)) { filesSkipped++; continue }
      if (BINARY_EXEC_EXTS.has(ext) || SCRIPT_LAUNCHER_EXTS.has(ext) || ARCHIVE_EXEC_EXTS.has(ext)) {
        // 仅用扩展名/元数据判定即可；仍读出小文本脚本以便内容检查
        if (!TEXT_EXTS.has(ext) && !BINARY_EXEC_EXTS.has(ext)) {
          descriptors.push({ path: rel, size: st.size })
          filesSkipped++
          continue
        }
        if (BINARY_EXEC_EXTS.has(ext)) {
          descriptors.push({ path: rel, size: st.size })
          filesScanned++
          continue
        }
      }
      const isTextCandidate = TEXT_EXTS.has(ext) || ext === '' || base.startsWith('.env') || base === 'dockerfile' || base === 'makefile'
      if (!isTextCandidate) { filesSkipped++; continue }
      if (st.size > maxFileBytes) {
        filesSkipped++
        continue
      }
      if (filesScanned >= maxFilesRead || totalBytesRead + st.size > maxTotalBytes) {
        truncated = true
        break
      }
      let buf
      try { buf = fs.readFileSync(absPath) } catch { filesSkipped++; continue }
      filesScanned++
      totalBytesRead += buf.length
      const magic = detectMagic(buf)
      if (magic) {
        descriptors.push({ path: rel, size: st.size, magic })
        continue
      }
      let content
      try { content = buf.toString('utf8') } catch { filesSkipped++; continue }
      if (content.includes('\u0000')) { filesSkipped++; continue }
      descriptors.push({ path: rel, size: st.size, content })
    }
  }
  walk(root, '')
  if (!hasSkillFile) {
    extraFindings.push({ id: 'missing_skill_file', category: 'context', severity: 'medium', message: '技能目录缺少 SKILL.md', file: 'SKILL.md', line: null, evidence: '' })
  }
  if (truncated && opts.reportTruncated !== false) {
    extraFindings.push({ id: 'scan_truncated', category: 'context', severity: 'low', message: '技能目录文本量超过扫描预算，部分文件未扫描', file: '(directory)', line: null, evidence: '' })
  }
  const result = runScan({ name: skillName, text, files: descriptors, extraFindings })
  return {
    name: result.name,
    path: root,
    verdict: result.verdict,
    riskScore: result.riskScore,
    findings: result.findings,
    filesScanned,
    filesSkipped,
    truncated,
  }
}

// ── 工具调用纯函数 ────────────────────────────────────────────────────────────
const SHELL_TOOL_RE = /(?:^|[^a-z])(?:bash|pwsh|powershell|sh|shell|exec|execute|terminal|command|cmd|spawn|subprocess|script|run)(?:[^a-z]|$)/
const FILE_TOOL_RE = /(?:^|[^a-z])(?:read|read_file|readfile|view|open|cat|load|write|write_file|edit|patch|apply_patch|delete|remove|move|copy|create)(?:[^a-z]|$)/
const COMMAND_KEYS = ['command', 'cmd', 'commandLine', 'commandline', 'script', 'code', 'input', 'text', 'shell', 'exec', 'args', 'argv']
const PATH_KEYS = ['path', 'file', 'file_path', 'filePath', 'filename', 'fileName', 'target', 'target_path', 'targetPath', 'dest', 'destination', 'source', 'src', 'dir', 'directory', 'cwd', 'from', 'to']

function collectStrings(value, out, depth = 0) {
  if (depth > 4 || value == null) return
  if (typeof value === 'string') { out.push(value); return }
  if (Array.isArray(value)) { for (const v of value) collectStrings(v, out, depth + 1); return }
  if (typeof value === 'object') { for (const v of Object.values(value)) collectStrings(v, out, depth + 1) }
}

/**
 * 扫描一次工具调用是否含危险命令/敏感路径。纯函数：不读文件、不写文件、不改入参、无随机/时间依赖。
 * @returns {{toolName:string,verdict:'allow'|'warn'|'block',riskScore:number,findings:Array<object>}}
 */
export function scanToolCall(toolName, args) {
  const rawName = String(toolName ?? '')
  const nameLower = rawName.toLowerCase()
  const baseName = nameLower.split(/[^a-z0-9_]+/).filter(Boolean).pop() ?? nameLower
  const collector = makeCollector()
  const argObj = args && typeof args === 'object' ? args : (typeof args === 'string' ? { command: args } : {})

  // 1) shell/命令类工具：扫描命令文本（不做文档/防御上下文降级）
  const looksLikeShell = SHELL_TOOL_RE.test(nameLower.replace(/[._:-]/g, ' ')) || ['bash', 'pwsh', 'powershell', 'sh', 'shell', 'exec', 'execute', 'terminal', 'terminal_send', 'terminal_open', 'run_command', 'run', 'spawn'].includes(baseName)
  if (looksLikeShell) {
    const texts = []
    for (const key of COMMAND_KEYS) {
      if (Object.prototype.hasOwnProperty.call(argObj, key)) collectStrings(argObj[key], texts)
    }
    if (!texts.length) collectStrings(argObj, texts)
    for (const cmd of texts) {
      if (!cmd || typeof cmd !== 'string') continue
      scanOneFile({ path: 'tool-call', content: cmd, magic: null }, collector, { commandMode: true, forceScript: true })
    }
  }

  // 2) 文件/路径类参数：拦截读取或写入高敏感凭据路径
  const pathValues = []
  if (argObj && typeof argObj === 'object' && !Array.isArray(argObj)) {
    for (const key of PATH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(argObj, key)) collectStrings(argObj[key], pathValues)
    }
  }
  if (typeof args === 'string' && !looksLikeShell) pathValues.push(args)
  // apply_patch（真实 DSH 参数 { input: '*** Begin Patch ... *** Update File: path' }）没有 path 键：
  // 从补丁头提取目标路径再走敏感路径判定，堵住写 ~/.ssh/authorized_keys 或嵌套 .env 的绕过（评审 M2）。
  if (argObj && typeof argObj === 'object' && (baseName === 'apply_patch' || /patch/i.test(rawName))) {
    for (const key of ['input', 'patch', 'diff']) {
      const text = argObj[key]
      if (typeof text !== 'string' || !text) continue
      for (const m of text.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/gm)) pathValues.push(m[1].replace(/^["'`]|["'`]$/g, ''))
      for (const m of text.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/gm)) pathValues.push(m[1].replace(/^["'`]|["'`]$/g, ''))
    }
  }
  const isFileTool = FILE_TOOL_RE.test(nameLower.replace(/[._:-]/g, ' ')) || pathValues.length > 0
  if (isFileTool && !looksLikeShell) {
    for (const p of pathValues) {
      if (!p || typeof p !== 'string' || p.length > 2000) continue
      const sens = matchSensitive(p)
      if (!sens.length) continue
      const onlyEnv = sens.every(s => !s.strong)
      if (sens.some(s => s.strong)) {
        collector.add('tool_sensitive_path_access', 'sensitive-data', 'high', `工具调用访问敏感凭据路径：${p}`, 'tool-call', null, p)
      } else if (onlyEnv) {
        collector.add('tool_sensitive_path_access', 'sensitive-data', 'medium', `工具调用访问敏感配置路径：${p}`, 'tool-call', null, p)
      }
    }
  }

  const agg = collector.finish()
  return { toolName: rawName, verdict: agg.verdict, riskScore: agg.riskScore, findings: agg.findings }
}

// ── 加载前完整性校验 ──────────────────────────────────────────────────────────
function textDerivedFromRaw(raw, candidate) {
  const body = stripFrontmatter(raw).trim()
  const cand = String(candidate ?? '').trim()
  if (!cand) return false
  if (cand === body) return true
  // 兼容 loadSkillBody 的截断格式：正文前 N 字符 + 固定提示尾巴
  const withoutTail = cand.replace(/\n\n…（正文 \d+ 字符，已截断到 \d+）\s*$/, '')
  if (withoutTail !== cand && withoutTail.length >= 200 && body.startsWith(withoutTail)) return true
  return false
}

/**
 * 加载前校验：隔离状态 + SKILL.md SHA-256。
 * 入参：{entry, text?, quarantinePath?, name?, expectedSha256?, allowUnverified?}
 *   entry 可用索引条目（name/path/sha256/source），text 省略时从 entry.path 读取原始文件；
 *   传入 text 时应为原始 SKILL.md（含 frontmatter）；也兼容 loadSkillBody 返回的已剥离/截断正文。
 * @returns {{ok:boolean,allowed:boolean,verified:boolean,quarantined:boolean,code:string,reason:string,name:string|null,path:string|null,expected:string|null,actual:string|null,source?:string,item?:object}}
 */
export function verifySkillIntegrity(input = {}) {
  const opts = input && typeof input === 'object' ? input : {}
  const entry = typeof opts.entry === 'string' ? { name: opts.entry } : (opts.entry && typeof opts.entry === 'object' ? opts.entry : {})
  const file = entry.path ?? entry.file ?? opts.path ?? null
  let name = entry.name ?? opts.name ?? null
  if (!name && file) name = path.basename(path.dirname(file))
  const qpath = opts.quarantinePath ?? opts.quarantine ?? entry.quarantinePath ?? opts.home
  const qdoc = loadQuarantine(qpath)
  const expectedRaw = entry.sha256 ?? entry.hash ?? opts.expectedSha256 ?? null
  const expected = typeof expectedRaw === 'string' && expectedRaw.trim() ? expectedRaw.trim().toLowerCase() : null

  let qitem = name ? qdoc.items[normName(name)] : null
  if (!qitem && file) {
    const abs = path.resolve(String(file))
    qitem = Object.values(qdoc.items).find(it => it.path && path.resolve(String(it.path)) === abs) ?? null
  }
  if (!qitem && expected) {
    // 同一内容被改名复制后仍按隔离记录的 SHA-256 拦截
    qitem = Object.values(qdoc.items).find(it => typeof it.sha256 === 'string' && it.sha256.toLowerCase() === expected) ?? null
  }
  if (qitem) {
    return {
      ok: false, allowed: false, verified: false, quarantined: true, code: 'quarantined',
      reason: `技能「${qitem.name}」处于隔离区，拒绝加载${qitem.reason ? `（${qitem.reason}）` : ''}`,
      name: name ?? qitem.name, path: file, expected, actual: null, item: qitem,
    }
  }
  // 防御纵深：索引里的隔离标记不依赖 quarantine.json 是否存在/可读（评审 M1）。
  if (entry && entry.quarantined === true) {
    return {
      ok: false, allowed: false, verified: false, quarantined: true, code: 'quarantined',
      reason: `索引将技能「${name ?? entry.name ?? ''}」标记为隔离（quarantined:true），拒绝加载`,
      name: name ?? entry.name ?? null, path: file, expected: null, actual: null,
    }
  }

  let diskRaw = null
  let diskHash = null
  if (file) {
    try { diskRaw = fs.readFileSync(String(file), 'utf8'); diskHash = sha256Text(diskRaw) } catch { /* ignore */ }
  }
  const hasProvided = typeof opts.text === 'string'
  const providedHash = hasProvided ? sha256Text(opts.text) : null

  if (!expected) {
    if (opts.allowUnverified === true) {
      return {
        ok: true, allowed: true, verified: false, quarantined: false, code: 'unverified',
        reason: '索引条目缺少 SHA-256，未验证完整性（allowUnverified=true）',
        name, path: file, expected: null, actual: providedHash ?? diskHash,
      }
    }
    return {
      ok: false, allowed: false, verified: false, quarantined: false, code: 'missing_hash',
      reason: '索引条目缺少 SHA-256，无法验证完整性；请重建索引后再加载',
      name, path: file, expected: null, actual: providedHash ?? diskHash,
    }
  }

  let actual = null
  let verified = false
  let source
  if (hasProvided) {
    if (providedHash === expected) {
      actual = providedHash
      verified = true
      source = 'text'
    } else if (diskHash === expected && diskRaw != null && textDerivedFromRaw(diskRaw, opts.text)) {
      actual = diskHash
      verified = true
      source = 'disk+derived-text'
    } else {
      actual = providedHash
    }
  } else if (diskHash != null) {
    actual = diskHash
    verified = diskHash === expected
    source = 'disk'
  }

  if (!hasProvided && diskHash == null) {
    return {
      ok: false, allowed: false, verified: false, quarantined: false, code: 'missing_file',
      reason: '无法读取技能文件，且未提供 text 用于校验',
      name, path: file, expected, actual: null,
    }
  }
  if (!verified) {
    return {
      ok: false, allowed: false, verified: false, quarantined: false, code: 'hash_mismatch',
      reason: '技能内容 SHA-256 与索引记录不一致（可能被篡改或索引过期），拒绝加载',
      name, path: file, expected, actual,
    }
  }
  // 目录指纹（评审 M3）：若索引记录了 dirSha256，则 SKILL.md 之外的兄弟脚本/资源变化也会被拒绝。
  const expectedDir = typeof entry.dirSha256 === 'string' && entry.dirSha256.trim() ? entry.dirSha256.trim().toLowerCase() : null
  if (expectedDir) {
    if (!file) {
      return { ok: false, allowed: false, verified: false, quarantined: false, code: 'missing_file', reason: '索引含目录指纹，但条目没有可读路径，无法校验目录完整性', name, path: null, expected, actual }
    }
    const fp = fingerprintSkillDir(path.dirname(String(file)))
    if (!fp.ok) {
      return { ok: false, allowed: false, verified: false, quarantined: false, code: 'missing_file', reason: `无法计算技能目录指纹：${fp.error ?? 'unknown'}`, name, path: file, expected, actual }
    }
    if (fp.dirSha256 !== expectedDir) {
      return {
        ok: false, allowed: false, verified: false, quarantined: false, code: 'dir_hash_mismatch',
        reason: '技能目录指纹与索引记录不一致（SKILL.md 之外的脚本/资源可能被改动），拒绝加载',
        name, path: file, expected, actual, dirExpected: expectedDir, dirActual: fp.dirSha256,
      }
    }
  }
  return {
    ok: true, allowed: true, verified: true, quarantined: false, code: 'ok', dirVerified: Boolean(expectedDir),
    reason: expectedDir ? 'SKILL.md SHA-256 与目录指纹均一致，且不在隔离区' : 'SHA-256 与索引一致，且不在隔离区',
    name, path: file, expected, actual, source,
  }
}
