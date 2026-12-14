// 技能索引的检索、路由与加载核心（无外部依赖，可单测）
//
// v0.3：从「关键词子串」升级为「中英双语概念扩展 + BM25 字段加权」。
// 目标不是做通用搜索引擎，而是把「用户的模糊任务描述」映射到「归档技能的能力描述」上：
//   - 中文需求经领域概念表扩展成英文技能词汇（调试、重构、评审、追问、验证、写作…）；
//   - 英文需求做轻量词干化与同义词扩展；
//   - 标题/描述/正文标题/正文摘录分字段加权；
//   - routeTask 输出可直接注入当轮上下文的候选（见 router.js）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.DSH_SKILL_ROUTER_HOME || os.homedir()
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

// ── 索引缓存（0.4.0）────────────────────────────────────────────────────────
// 按文件 mtimeMs + size 判定是否可复用，避免每轮重读并解析约 1.2MB 的索引 JSON。
// 命中时返回同一个 entries 数组引用：searchEntries 的 WeakMap 语料缓存因此能跨轮复用，
// 热路径不再重复构建 BM25 语料。文件变化（重建索引）或调用 clearIndexCache() 后自动失效。
const indexCache = new Map()

/** 清空索引缓存（测试需要模拟冷加载、或外部刚改写索引文件但 mtime/size 未变时调用）。 */
export function clearIndexCache() {
  indexCache.clear()
}

function fileStamp(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    return { stamp: `${stat.mtimeMs}:${stat.size}`, mtimeMs: stat.mtimeMs }
  } catch {
    return null
  }
}

/** 载入索引：优先 JSON，其次 Markdown。返回 { entries, source, mtime }；结果按 mtimeMs+size 缓存。 */
export function loadIndex(opts = {}) {
  const jsonPath = opts.indexJson ?? DEFAULT_INDEX_JSON
  const jsonInfo = fileStamp(jsonPath)
  if (jsonInfo) {
    const hit = indexCache.get(jsonPath)
    if (hit && hit.stamp === jsonInfo.stamp) return { ...hit.value }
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
              headings: Array.isArray(s.headings) ? s.headings : [],
              excerpt: typeof s.excerpt === 'string' ? s.excerpt : '',
              // 0.4.0：透传安全分级与完整性校验字段（旧索引没有时为 null，不伪造默认值时同样透明）
              sha256: typeof s.sha256 === 'string' ? s.sha256 : null,
              dirSha256: typeof s.dirSha256 === 'string' ? s.dirSha256 : null,
              dirFileCount: Number.isFinite(s.dirFileCount) ? s.dirFileCount : null,
              trust: s.trust ?? null,
              quarantined: s.quarantined === true,
            })
          }
        }
        if (entries.length) {
          const value = { entries, source: jsonPath, mtime: jsonInfo.mtimeMs }
          indexCache.set(jsonPath, { stamp: jsonInfo.stamp, value })
          return { ...value }
        }
      } catch { /* JSON 损坏：清掉该项缓存并回退 Markdown */ }
    }
    indexCache.delete(jsonPath)
  } else {
    indexCache.delete(jsonPath)
  }

  const mdPath = opts.indexMd ?? DEFAULT_INDEX_MD
  const mdInfo = fileStamp(mdPath)
  if (mdInfo) {
    const hit = indexCache.get(mdPath)
    if (hit && hit.stamp === mdInfo.stamp) return { ...hit.value }
    const md = safeRead(mdPath)
    if (md) {
      const entries = parseMarkdownIndex(md).map(e => ({ ...e, sha256: null, trust: null }))
      const value = { entries, source: mdPath, mtime: mdInfo.mtimeMs }
      indexCache.set(mdPath, { stamp: mdInfo.stamp, value })
      return { ...value }
    }
    indexCache.delete(mdPath)
  } else {
    indexCache.delete(mdPath)
  }
  return { entries: [], source: null, mtime: 0 }
}

/** 旧版别名表（幻灯片、营销、文档办公等领域）。保留导出以兼容旧调用方。 */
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

/**
 * 领域概念表：把「任务意图」展开成技能描述里真正出现的英文词汇。
 * 每条 = 中文触发词（子串匹配）+ 英文技能词汇 + 面向模型/用户的中文理由标签。
 * 宁可多列同义词，排名交给 IDF 与字段权重；不要在这里放纯泛化词（如「东西」「做」）。
 */
const concept = (label, zh, en) => ({ label, zh, en })
export const CONCEPTS = {
  debug: concept('调试/根因', [
    '调试', '排查', '排错', '根因', '报错', '出错', '错误', '崩溃', '挂了', '不工作', '不生效', '失效',
    '修复', '修bug', '修 bug', '出毛病', '故障', '回归', '复现', '为什么会', '定位问题', '哪里错',
  ], [
    'debug', 'debugging', 'bug', 'bugs', 'buggy', 'diagnose', 'diagnosing', 'diagnosis', 'troubleshoot',
    'root cause', 'failure', 'failing', 'fail', 'failed', 'broken', 'crash', 'crashes', 'error', 'errors',
    'fix', 'fixes', 'fixing', 'regression', 'reproduce', 'repro', 'issue', 'defect', 'wrong', 'stuck',
  ]),
  planning: concept('需求/规划/规格', [
    '需求', '规格', '计划', '规划', '方案', '拆解', '拆分', '任务分解', '工单', '路线图', '想清楚', '对齐', '澄清',
    '先想', '从哪开始', '怎么做', '设计一下', '问清楚', '需求分析', '拆成', '排计划', '排期',
  ], [
    'spec', 'specification', 'plan', 'planning', 'requirement', 'requirements', 'ticket', 'tickets', 'breakdown',
    'wayfinder', 'clarify', 'clarifying', 'roadmap', 'proposal', 'design', 'prd', 'triage', 'to-spec', 'to-tickets',
    'planning', 'shape', 'sharpen', 'reframe', 'in-your-own-words', 'ask-matt', 'triage', 'software-factory',
  ]),
  grill: concept('追问/压力测试', [
    '追问', '拷问', '面试', '质询', '压力测试', '挑刺', '挑战我的', '挑战这个', '找我漏洞', '多模型评审', '对抗性', '审问',
    'grill', 'grill me', 'grilling', '尖锐提问', '反问我', '逼问', '挑战一下我的方案', '找盲点', '盲点',
  ], [
    'grill', 'grilling', 'grill-me', 'grill-with-docs', 'interview', 'interrogate', 'interrogation', 'stress-test', 'stress',
    'adversarial', 'challenge', 'critique', 'blind', 'blind-spots', 'questionnaire', 'to-questionnaire', 'ask', 'questions',
    'sharpen',
  ]),
  tickets: concept('工单/拆票/规格落地', [
    '工单', '票据', '拆成工单', '拆票', 'ticket', 'tickets', '任务票', '执行票', '可执行的工单', '拆成任务', '拆成可执行', '任务清单', '落地任务',
  ], [
    'to-tickets', 'ticket', 'tickets', 'to-spec', 'spec', 'specification', 'implement-spec', 'implement', 'wayfinder',
    'breakdown', 'tracer', 'tracker', 'issues',
  ]),
  humanize: concept('去AI味/人味改写', [
    '人味', '人话', '有个人味', '个人风格', 'ai味', 'ai 味', '机器味', '去ai', '去 ai', '不像ai', '不像 ai', '太像ai',
    '太像 ai', '润色得自然', '改得自然', '自然一点', '地道', '说人话', '去模板味', 'ai痕迹', 'ai 痕迹', '太模板',
  ], [
    'humanize', 'humanizer', 'humanize-zh', 'humanize-text', 'unslop', 'ai', 'tells', 'voice', 'tone', 'natural', 'style',
    'rewrite', 'editing', 'writing', 'prose', 'slop',
  ]),
  architecture: concept('架构/重构/设计', [
    '架构', '重构', '代码太绕', '代码乱', '代码质量', '模块', '模块化', '抽象', '难维护', '解耦', '耦合', '边界',
    '领域模型', '术语', '命名', '接口设计', '类型设计', '深模块', '复杂度', '代码结构', '重新设计', '可维护', '可读性',
    '代码的味道', '坏味道', '技术债', '简化', '精简', '删代码', '清理代码',
  ], [
    'architect', 'architecture', 'refactor', 'refactoring', 'design', 'designing', 'module', 'modules', 'modular',
    'codebase', 'deep', 'deepen', 'deepening', 'deep-modules', 'coupling', 'boundary', 'domain', 'modeling',
    'domain-modeling', 'glossary', 'terminology', 'code quality', 'structure', 'improve-codebase-architecture',
    'codebase-design', 'codebase', 'maintainability', 'readability', 'simplify', 'simplification', 'simplifications',
    'subtract', 'laziness', 'cleanup', 'no-comments', 'no-prose', 'comments', 'prose', 'lint', 'pattern', 'patterns',
  ]),
  review: concept('评审/改动影响', [
    '评审', '审查', '代码审查', '复查', '检查改动', '检查代码', '检查一下', '合并前检查', '影响范围', '影响面', '会不会坏',
    '改动会影响', '这次改动', '这个改动', '我的改动', '提交前', '把关', '挑错', '找问题',
  ], [
    'review', 'code-review', 'pr', 'pull request', 'diff', 'critique', 'feedback', 'standards', 'blast', 'blast-radius',
    'impact', 'risk', 'merge-conflict', 'triage', 'audit', 'verify', 'proof', 'critic', 'reviewer', 'pr-review-canvas',
  ]),
  test: concept('测试/TDD', [
    '测试', '测试一下', '测一下', '跑测试', '跑一下测试', '运行测试', '测试测试', '单测', '单元测试', '验收测试',
    '测试驱动', '写测试', '写一个测试', '写个测试', '测试用例', '回归测试', '覆盖率', '验证行为', '先写测试',
    '失败测试', '红绿', '集成测试', '功能测试', '补测试', '加测试', '增加测试', '自动化测试', '端到端测试', '测试脚本',
  ], [
    'test', 'tests', 'testing', 'tdd', 'vitest', 'jest', 'unit', 'integration', 'spec', 'verify', 'verification',
    'behavior', 'red-green', 'failing test', 'regression test', 'pytest', 'playwright', 'coverage', 'assert', 'assertion',
  ]),
  abtest: concept('A/B 测试/实验', [
    'a/b', 'a/b测试', 'a/b 测试', 'ab测试', 'ab 测试', 'ab实验', 'ab 实验', 'ab test', '对照实验', '对照测试', '分流实验', '实验组', '变量实验', '假设检验',
  ], [
    'ab', 'experiment', 'experiments', 'experimentation', 'split test', 'multivariate', 'variant', 'variants', 'hypothesis',
    'conversion', 'cro', 'ab-test-setup', 'ab-testing', 'statistical', 'significance',
  ]),
  implementation: concept('实现/编码', [
    '实现', '开发', '动手写', '编码', '落地', '动手做', '完成任务', '按规格实现', '按计划实现', '写代码', '开始写', '写一个功能', '新功能',
  ], [
    'implement', 'implementation', 'implement-spec', 'build', 'code', 'coding', 'feature', 'develop', 'development',
    'ship', 'software-factory', 'ticket', 'tracer', 'prototype', 'wizard',
  ]),
  prototype: concept('原型/试验', [
    '原型', '试验', '试做', '先做一个看看', '可行性', '探针', '验证想法', '搭个demo', '搭个 demo', 'demo', '草稿', '试做一个', '先试做',
  ], [
    'prototype', 'prototyping', 'spike', 'throwaway', 'experiment', 'feasibility', 'probe', 'demo', 'sanity-check', 'wizard',
  ]),
  parallel: concept('并行/多方案', [
    '并行', '同时开几个', '多方案', '多个方案', '几个agent', '几个 agent', '多个代理', '子代理', '竞争', '对比方案', '多个候选',
    '投票', '赛马', '并行查', '并行做', '分工', '一群', '蜂群', '众包', '同时做',
  ], [
    'parallel', 'subagent', 'subagents', 'swarm', 'arena', 'candidate', 'candidates', 'compete', 'race', 'fan-out', 'workflow',
    'agent', 'agents', 'delegate', 'worker', 'workers', 'worktree', 'worktrees', 'parallelize', 'poteto-mode', 'chief-of-staff',
  ]),
  verification: concept('验证/证据/实测', [
    '验证', '证明', '证据', '实测', '自证', '确保正确', '证明有效', '验收', '检查结果', '可复现', '测一测', '真的有用', '跑通', '能不能用', '确认有效',
  ], [
    'verify', 'verification', 'prove', 'proof', 'evidence', 'test', 'check', 'validate', 'validation', 'reproduce', 'reproducible',
    'benchmark', 'show-me-your-work', 'verify-and-ship', 'prove-it-works', 'experience', 'measured', 'audit',
  ]),
  explain: concept('解释/教学/理解', [
    '解释', '为什么', '原理', '讲清楚', '讲明白', '通俗', '看不懂', '教我', '教学', '梳理逻辑', '走读', '理解代码', '怎么工作',
    '怎么实现', '什么意思', '帮我理解', '搞懂', '讲讲', '说人话', '用自己的话', '复盘',
  ], [
    'explain', 'why', 'how', 'teach', 'teaches', 'teaching', 'understand', 'walkthrough', 'overview', 'tutorial', 'rationale',
    'concept', 'learn', 'learning', 'glossary', 'glossary-format', 'comprehension', 'in-your-own-words', 'clarify', 'brown',
    'explain-the-number', 'ketchup', 'bro', 'reflect',
  ]),
  writing: concept('写作/文档/去AI味', [
    '写作', '写文章', '写文档', '写说明', '润色文章', '润色文案', '文字润色', '改文章', '写得清楚', '去ai味', '去 ai 味', '不像ai', '不像 ai', '文案规范',
    '技术写作', '写报告', '汇报', '写邮件', '邮件', '写周报', '写文案', '改文案', '措辞', '行文', '文章', '写一篇', '做个文档',
  ], [
    'writing', 'write', 'written', 'docs', 'documentation', 'technical-writing', 'prose', 'copywriting', 'humanize', 'unslop',
    'style', 'edit', 'editing', 'rewrite', 'email', 'newsletter', 'article', 'guide', 'readme', 'perfect-docs', 'writing-for-agents',
    'writing-shape', 'writing-beats', 'writing-fragments', 'writing-standard', 'writing-skills', 'no-prose', 'concise',
  ]),
  handoff: concept('交接/续接/上下文', [
    '交接', '换会话', '新会话', '续接', '续跑', '上下文压缩', '总结进度', '留给下一个', '上下文太长', '压缩对话', '聊太长了', '接手', '接续',
  ], [
    'handoff', 'context', 'compact', 'compaction', 'resume', 'continue', 'session', 'summary', 'progress', 'state', 'chief-of-staff',
    'claude-handoff', 'handoff', 'remember', 'memory', 'session-start', 'recall',
  ]),
  research: concept('调研/找资料', [
    '调研', '研究', '查资料', '查文献', '找一手资料', '找来源', '调查', '竞品', '信息收集', '资料', '做研究', '仔细查',
  ], [
    'research', 'matt-research', 'investigate', 'investigation', 'sources', 'primary', 'primary-source', 'evidence', 'citation',
    'citations', 'lookup', 'survey', 'research-guide', 'research-report', 'research-deep', 'legwork', 'cited',
  ]),
  performance: concept('性能/基准/慢', [
    '性能', '慢', '卡顿', '耗时', '优化速度', '吞吐', '延迟', '基准', '性能下降', '很卡', '跑得慢', '加速', '速度', '内存占用', '资源占用',
  ], [
    'performance', 'slow', 'latency', 'throughput', 'benchmark', 'profile', 'profiling', 'optimize', 'optimization', 'speed',
    'fast', 'regression', 'measure', 'measurement', 'tuning', 'benchmark-checklist', 'explain-the-number', 'perf', 'memory',
  ]),
  typescript: concept('TypeScript/类型', [
    'typescript', '类型', '类型签名', '类型系统', '泛型', '接口类型', '类型定义', '静态类型', 'ts', 'tsx', '类型草图', '签名草图',
  ], [
    'typescript', 'types', 'type', 'type-signature', 'signature', 'interface', 'generic', 'generics', 'typing', 'ts', 'tsx',
    'typescript-best-practices', 'typescript-best-practices', 'statechart', 'type-system-discipline', 'architect',
  ]),
  formal: concept('状态机/形式化验证', [
    '状态机', '状态转换', '形式化', '不变量', '模型检验', '定理证明', '状态图', '状态迁移图', '形式验证', '性质证明',
  ], [
    'statechart', 'state-machines', 'statechart', 'machine', 'tla', 'tla+', 'tlc', 'lean', 'formal', 'formal-verification',
    'invariant', 'proof', 'model-check', 'create-formal-verification-skill', 'maintain-formal-verification-skill',
  ]),
  skillAuthored: concept('技能/提示词/给Agent写文档', [
    '技能', '写技能', '做技能', '创建技能', '写skill', '写 skill', '技能创作', '技能规范', '写提示词', '提示词', '工具定义',
    '给agent看', 'agents.md', 'agents md', '写文档给ai', '改技能', '技能路由', '技能库', '技能索引', '提示词工程',
  ], [
    'skill', 'skills', 'skill-creator', 'writing-for-agents', 'skill-librarian', 'prompt', 'prompting', 'agent', 'agents',
    'instructions', 'tool', 'definition', 'tool-design', 'agent-experience', 'writing-skills', 'skill-creator', 'dsh-doc',
    'dsh-plugin-guide', 'create-plugin', 'automate-me', 'teach', 'writing-for-agents',
  ]),
  ui: concept('UI/前端/设计系统', [
    '界面', '交互', '用户体验', '样式', '视觉', '布局', '响应式', '移动端', '网页', '官网', '落地页', '信息图', '仪表盘', '页面',
    '前端组件', '审美', '排版', '配色', '主题', '设计感', '网站',
  ], [
    'ui', 'ux', 'interface', 'interaction', 'visual', 'design', 'layout', 'responsive', 'frontend', 'web', 'landing',
    'page', 'css', 'html', 'component', 'components', 'theme', 'style', 'poster', 'card', 'infographic', 'chart',
    'dashboard', 'figma', 'design-system', 'styling', 'dsh-client-ui-ux', 'dsh-responsive-ui', 'frontend-slides', 'web',
  ]),
  quality: concept('代码工艺/砍复杂度', [
    '代码质量', '洁癖', '写干净', '少写代码', '删代码', '去注释', '去掉注释', '代码注释', '注释', '删掉', '删了', '太多', '重复代码', '重复劳动', '编码规范',
    '写出好代码', '更简单', '过度设计', '偷懒', '省事', '一次性', '可读', '删掉没用的',
  ], [
    'clean', 'cleanup', 'simplify', 'simplification', 'subtract', 'prose', 'comments', 'no-comments', 'no-prose', 'laziness',
    'quality', 'maintain', 'maintainability', 'readability', 'debt', 'duplication', 'redundant', 'dead', 'boundary-discipline',
    'foundational-thinking', 'type-system-discipline', 'make-operations-idempotent', 'fix-root-causes', 'prove-it-works',
    'sequence-verifiable-units', 'test-behavior-not-implementation', 'boundary', 'minimize-reader-load', 'model-the-domain',
  ]),
  safety: concept('风险/影响面/迁移', [
    '安全', '风险', '会不会影响别的', '影响面', '爆炸半径', '兼容', '回滚', '删掉这个会影响什么', '迁移', '旧接口', '删旧', '兼容性',
    '连锁反应', '波及', '调用方', '有什么副作用',
  ], [
    'safety', 'risk', 'blast-radius', 'impact', 'break', 'compat', 'compatibility', 'rollback', 'migration', 'migrate',
    'callers', 'legacy', 'delete', 'deprecate', 'breaking', 'upgrade', 'upgrading', 'maintain', 'audit',
  ]),
  blast: concept('变更影响面/风险', [
    '影响范围', '影响面', '会不会影响别的', '会不会影响其他', '会影响什么', '会坏什么', '爆炸半径', '改动风险', '风险',
    '有什么风险', '看看风险', '风险大吗', '波及', '连锁反应', '会不会破坏', '破坏什么', '安全吗', '会不会坏', '影响哪些',
    '会破坏', '影响其他', '影响别的',
  ], [
    'blast', 'radius', 'blast-radius', 'break', 'breaking', 'impact', 'risk', 'safety', 'affect', 'affected',
    'dependents', 'callers', 'downstream', 'compatibility', 'what-could-break', 'ship',
  ]),
  pr: concept('PR/提交/推送', [
    '提pr', '提 pr', '开pr', '开 pr', '提交代码', '提交改动', '推送', '发布pr', '写pr', 'pr说明', 'pr 说明', '拉请求', '合并请求', '代码提交',
  ], [
    'pr', 'pull-request', 'pull request', 'github', 'push', 'publish', 'commit', 'description', 'pr-description', 'pull',
    'merge', 'gh-publish', 'dsh-pr-description', 'release', 'changelog', 'ship',
  ]),
  retro: concept('复盘/反思/经验', [
    '复盘', '反思', '回顾', '总结经验', '吸取教训', '事后', '沉淀经验', '写成技能', '经验教训', '根因分析', '反思一下', '哪里做得不好',
  ], [
    'retro', 'retrospective', 'reflect', 'reflection', 'lessons', 'lesson', 'learn', 'postmortem', 'retrospective', 'learnings', 'encode',
  ]),
  setupConfig: concept('配置/安装/搭环境', [
    '搭环境', '环境搭建', '初始化项目', '接入项目', '配置项目', '配置钩子', '加个钩子', '安装钩子', 'pre-commit', '提交前检查',
    '设置项目', '项目初始化', '脚手架', '迁移到',
  ], [
    'setup', 'configure', 'configuration', 'install', 'installation', 'init', 'initialize', 'hook', 'hooks', 'pre-commit',
    'husky', 'lint-staged', 'issue-tracker', 'gitlab', 'linear', 'pre-commit', 'setup-matt-pocock-skills', 'setup-pstack',
    'setup-ts-deep-modules', 'setup-pre-commit', 'wizard', 'migrate-to-shoehorn', 'scaffold', 'scaffold-exercises',
  ]),
  cleanup: concept('清理/整理/重构代码', [
    '整理', '清理', '收拾', '重构一下', '简化一下', '优化一下', '改干净', '理一理', '梳理一下', '代码整理', '整理代码',
  ], [
    'cleanup', 'clean', 'refactor', 'refactoring', 'simplify', 'simplification', 'improve', 'structure',
    'correct', 'unslop', 'no-comments', 'no-prose', 'subtract', 'laziness', 'maintain',
  ]),
  rough: concept('可靠性/靠谱', [
    '靠谱', '健壮', '稳固', '稳一点', '少出错', '别出错', '防呆', '鲁棒', '边界情况', '异常处理', '容错', '质量把关', '严谨',
  ], [
    'robust', 'robustness', 'reliable', 'reliability', 'boundary', 'boundary-discipline', 'error', 'handling', 'validate',
    'validation', 'guard', 'invariant', 'type-system-discipline', 'make-operations-idempotent', 'guard-the-context-window',
    'readability', 'correct', 'prove-it-works', 'test-behavior-not-implementation',
  ]),
  learn: concept('学习/掌握/训练', [
    '学习', '学会', '掌握', '教程', '课程', '教学一下', '带我学', '从零学', '教我学', '训练', '练习题', '讲解一下',
  ], [
    'teach', 'learning', 'learn', 'tutorial', 'lesson', 'course', 'exercise', 'exercises', 'scaffold-exercises', 'teach',
    'explain', 'how', 'why', 'walkthrough',
  ]),
  decision: concept('决策/取舍/比较', [
    '取舍', '对比', '选型', '抉择', '怎么选', '选哪个', '优缺点', '权衡', '比较一下', '方案对比', '判断一下', '评估', '值得吗', '换个角度', '换思路',
  ], [
    'decision', 'tradeoff', 'tradeoffs', 'compare', 'comparison', 'choose', 'choice', 'evaluate', 'evaluation', 'options',
    'alternative', 'alternatives', 'reframe', 'design space', 'principle-exhaust-the-design-space', 'arena', 'grill', 'why',
    'research', 'questionnaire', 'to-questionnaire', 'decide', 'judgment',
  ]),
  clarity: concept('澄清/理清/重述', [
    '理清', '说不清', '没想明白', '脑子乱', '一团乱', '重述', '复述', '确认理解', '确认目标', '我到底要什么', '帮我想想', '重新表述', '说清楚',
  ], [
    'clarify', 'reframe', 'understand', 'restate', 'in-your-own-words', 'wait-what', 'grilling', 'grill', 'interview', 'questionnaire',
    'ask-matt', 'brainstorm', 'sharpen', 'problem', 'goals',
  ]),
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'was', 'were', 'will', 'can', 'could',
  'would', 'should', 'use', 'using', 'used', 'when', 'then', 'than', 'not', 'but', 'all', 'any', 'has', 'have', 'had', 'its',
  'it', 'is', 'to', 'of', 'in', 'on', 'or', 'as', 'at', 'by', 'be', 'an', 'a', 'about', 'how', 'what', 'why', 'which', 'who',
  'do', 'does', 'did', 'my', 'me', 'we', 'our', 'their', 'they', 'them', 'there', 'here', 'so', 'if', 'up', 'out', 'off', 'no',
  'also', 'just', 'make', 'makes', 'made', 'get', 'gets', 'got', 'need', 'needs', 'want', 'wants', 'like', 'one', 'two', 'more',
  'most', 'very', 'some', 'such', 'only', 'other', 'over', 'under', 'after', 'before', 'while', 'without', 'within', 'through',
  'via', 'per', 'each', 'both', 'own', 'same', 'too', 'now', 'new', 'well', 'way', 'thing', 'things', 'work', 'working',
])

const CJK_RE = /[\u3400-\u9fff]/

// 常见虚词二元组不参与打分，否则「帮我/这个/一下」这类词会在中文技能正文里制造假命中。
const CJK_STOP_BIGRAMS = new Set([
  '帮我', '一下', '这个', '那个', '一个', '我们', '我的', '你的', '可以', '能不', '不能', '是否', '如果', '怎么',
  '什么', '时候', '现在', '已经', '因为', '所以', '但是', '而且', '或者', '然后', '还是', '就是', '没有', '不是',
  '只是', '这样', '那样', '有没', '有没有', '哪些', '一份', '一封', '各种', '一些', '以及', '同时', '之后', '之前',
  '里面', '出来', '起来', '过来', '下来', '一起', '直接', '具体', '简单', '方便', '大概', '可能', '应该', '必须',
  '想要', '希望', '麻烦', '谢谢', '请问', '对于', '关于', '通过', '进行', '作为', '用于', '能够', '哪个', '多少',
  '为什么', '怎样', '如何', '是不是', '能不能', '可不可以', '这个', '那段', '这段', '那位', '哪位', '这份', '那份',
])

/** 轻量词干化：只处理最常见的英文屈折后缀，足够让 debugging↔debug、tests↔test 对齐。 */
export function stem(raw) {
  let w = String(raw ?? '').toLowerCase()
  if (w.length <= 2) return w
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
  if (w.endsWith('sses') && w.length > 5) return w.slice(0, -2)
  if (w.endsWith('ing') && w.length > 5) {
    let b = w.slice(0, -3)
    if (/([bgmnprt])\1$/.test(b)) b = b.slice(0, -1)
    return b
  }
  if (w.endsWith('ing') && w.length > 4) return w.slice(0, -3)
  if (w.endsWith('ed') && w.length > 4) {
    let b = w.slice(0, -2)
    if (/([bgmnprt])\1$/.test(b)) b = b.slice(0, -1)
    return b
  }
  if (/(?:xes|ches|shes|zes)$/.test(w) && w.length > 4) return w.slice(0, -2)
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w) && w.length > 3) return w.slice(0, -1)
  return w
}

function wordTokens(text) {
  return String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []
}

function cjkBigrams(text) {
  const out = []
  for (const run of String(text ?? '').match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length === 1) { if (!CJK_STOP_BIGRAMS.has(run)) out.push(run) }
    else for (let i = 0; i < run.length - 1; i++) {
      const b = run.slice(i, i + 2)
      if (!CJK_STOP_BIGRAMS.has(b)) out.push(b)
    }
  }
  return out
}

/** 文档分字段分词：英文词干 + 中文二元组 */
function tokenizeNatural(text) {
  const out = []
  for (const w of wordTokens(text)) {
    if (w.length < 2 || /^\d+$/.test(w) || STOPWORDS.has(w)) continue
    const s = stem(w)
    if (s.length < 2 || STOPWORDS.has(s)) continue
    out.push(s)
  }
  for (const b of cjkBigrams(text)) out.push(b)
  return out
}

function expandConceptTerms(def, rawLower, rawStems, add) {
  let hit = false
  for (const z of def.zh ?? []) {
    if (z && rawLower.includes(String(z).toLowerCase())) { hit = true; break }
  }
  if (!hit) {
    for (const e of def.en ?? []) {
      const toks = wordTokens(e).map(stem).filter(t => t.length >= 2 && !STOPWORDS.has(t))
      if (!toks.length) continue
      // 多词术语要求每个词都在原始查询里；单词术语直接看词干集合
      if (toks.every(t => rawStems.has(t))) { hit = true; break }
    }
  }
  if (!hit) return false
  add(def.en, 0.8, def.label)
  return true
}

/**
 * 分析查询：返回 { terms: Map<term, weight>, concepts: string[], labelsByTerm: Map<term, Set<label>> }。
 * 原始英文词权重 1；旧别名表与领域概念表扩展词权重约 0.8；中文二元组权重 0.45（只在中文文档里命中）。
 */
export function analyzeQuery(query) {
  const raw = String(query ?? '').toLowerCase()
  const terms = new Map()
  const labelsByTerm = new Map()
  const add = (tokenOrPhrase, weight, label) => {
    const toks = wordTokens(tokenOrPhrase).length ? wordTokens(tokenOrPhrase) : [String(tokenOrPhrase).toLowerCase()]
    for (let t of toks) {
      if (t.length < 2 && !CJK_RE.test(t)) continue
      if (STOPWORDS.has(t)) continue
      if (/^[a-z0-9]+$/.test(t)) t = stem(t)
      if (t.length < 2 && !CJK_RE.test(t)) continue
      if (CJK_RE.test(t)) {
        // 中文词条 → 取其中文二元组
        if (t.length > 2) {
          for (const b of cjkBigrams(t)) {
            if (!terms.has(b) || terms.get(b) < weight) terms.set(b, weight)
          }
          continue
        }
      }
      const prev = terms.get(t) ?? 0
      if (weight > prev) terms.set(t, weight)
      if (label) {
        if (!labelsByTerm.has(t)) labelsByTerm.set(t, new Set())
        labelsByTerm.get(t).add(label)
      }
    }
  }

  const rawWords = wordTokens(raw)
  const rawStems = new Set(rawWords.map(stem))
  for (const w of rawWords) {
    if (w.length < 2 || /^\d+$/.test(w) || STOPWORDS.has(stem(w))) continue
    add(w, 1.0)
  }
  for (const b of cjkBigrams(raw)) add(b, 0.45)

  const labels = new Set()
  for (const [zh, ens] of Object.entries(ALIASES)) {
    if (raw.includes(zh.toLowerCase())) {
      for (const en of ens) add(en, 0.82, zh)
      labels.add(zh)
    }
  }
  for (const def of Object.values(CONCEPTS)) {
    if (expandConceptTerms(def, raw, rawStems, (ens, w, label) => {
      for (const en of ens ?? []) add(en, w, label)
      if (def.label) labels.add(def.label)
    })) { /* label already recorded by add */ }
  }
  return { terms, concepts: [...labels], labelsByTerm }
}

// ── 语料与打分（BM25F 风格）─────────────────────────────────────────────────
// 正文摘录只有 1600 字符左右，但它是区分「同名泛化词」的关键（例如 no-comments / prove-it-works）。
const FIELD_WEIGHTS = { name: 5.0, desc: 2.6, headings: 1.3, excerpt: 0.32 }
const K1 = 1.25
const B = 0.62
const corpusCache = new WeakMap()
/** 反馈 boost 的乘性绝对值上限（0.15 → 分数最多 ×1.15 / ×0.85）。与 lib/feedback.js 的 MAX_ABS_BOOST 对齐。 */
export const MAX_BOOST = 0.15

const round2 = (n) => Math.round(n * 100) / 100
const round4 = (n) => Math.round(n * 10000) / 10000
const clampBoost = (n) => Math.max(-MAX_BOOST, Math.min(MAX_BOOST, n))

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 把 boosts（Map 或普通对象，键为技能名、值为有符号系数）规范化为 Map<小写技能名, clamp 后的 boost>。
 * 只接受有限数字；非数字/NaN/超出 ±MAX_BOOST 的值会被忽略或 clamp，防止调用方传入过大系数破坏排序。
 */
export function normalizeBoosts(boosts) {
  const out = new Map()
  if (!boosts) return out
  const entries = boosts instanceof Map ? boosts.entries() : (isPlainObject(boosts) ? Object.entries(boosts) : [])
  for (const [rawKey, rawValue] of entries) {
    if (typeof rawKey !== 'string' || typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue
    const key = rawKey.trim().toLowerCase()
    if (!key) continue
    const value = round4(clampBoost(rawValue))
    if (value !== 0) out.set(key, value)
  }
  return out
}

/**
 * 只对已有候选做有界重排：score' = baseScore * (1 + clamp(boost, ±MAX_BOOST))。
 * - 不新增任何候选（只映射传入的 hits）；
 * - 不会把分数变成 0 或负数；
 * - 只有命中非零 boost 的候选才带 baseScore/boost 解释字段（未命中者保持原对象，向后兼容）。
 */
export function applyScoreBoosts(hits, boosts) {
  const map = normalizeBoosts(boosts)
  if (!map.size) return hits
  const out = hits.map(h => {
    const b = map.get(String(h.name ?? '').toLowerCase())
    if (!b) return h
    const base = Number.isFinite(h.baseScore) ? h.baseScore : Number(h.score)
    const adjusted = round2(base * (1 + b))
    return { ...h, score: adjusted, baseScore: round2(base), boost: b }
  })
  out.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  return out
}

function countTokens(tokens) {
  const m = new Map()
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1)
  return m
}

function buildDoc(entry) {
  const nameTokens = wordTokens(String(entry.name ?? '').replace(/[-_]+/g, ' ')).map(stem).filter(t => t.length >= 2 && !STOPWORDS.has(t))
  const fields = {
    name: countTokens(nameTokens),
    desc: countTokens(tokenizeNatural(entry.desc ?? '')),
    headings: countTokens(tokenizeNatural(Array.isArray(entry.headings) ? entry.headings.join(' ') : '')),
    excerpt: countTokens(tokenizeNatural(entry.excerpt ?? '')),
  }
  let weightedLen = 0
  for (const [f, w] of Object.entries(FIELD_WEIGHTS)) {
    let total = 0
    for (const n of fields[f].values()) total += n
    weightedLen += w * total
  }
  return { entry, fields, weightedLen }
}

function getCorpus(entries) {
  let corpus = corpusCache.get(entries)
  if (corpus) return corpus
  const docs = entries.map(buildDoc)
  const df = new Map()
  let totalLen = 0
  for (const d of docs) {
    totalLen += d.weightedLen
    const seen = new Set()
    for (const f of Object.keys(FIELD_WEIGHTS)) for (const t of d.fields[f].keys()) seen.add(t)
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1)
  }
  const N = docs.length
  const avgLen = N ? totalLen / N : 1
  const idf = new Map()
  for (const [t, n] of df) idf.set(t, Math.log(1 + (N - n + 0.5) / (n + 0.5)))
  corpus = { docs, idf, avgLen: avgLen || 1 }
  corpusCache.set(entries, corpus)
  return corpus
}

/**
 * 检索：返回按分数排序的 top-N（分数为 0 的不返回）。带分词、词干、别名/概念扩展与字段加权（BM25F 风格）。
 * 第 4 参数可选：直接传 boosts（Map 或普通对象）或 options 对象 `{ boosts }`。
 * boosts 只作用于已有候选的最终分数（乘性、有界 ±MAX_BOOST），不改变召回集合，也不会让零匹配技能凭空出现。
 */
export function searchEntries(entries, query, limit = 8, boostsOrOptions = undefined) {
  const q = analyzeQuery(query)
  if (!q.terms.size) return []
  let boosts
  if (boostsOrOptions instanceof Map) boosts = boostsOrOptions
  else if (isPlainObject(boostsOrOptions)) {
    boosts = Object.prototype.hasOwnProperty.call(boostsOrOptions, 'boosts') ? boostsOrOptions.boosts : boostsOrOptions
  }
  const corpus = getCorpus(entries)
  const scored = []
  const { docs, idf, avgLen } = corpus
  for (const d of docs) {
    let score = 0
    const matched = []
    for (const [term, qw] of q.terms) {
      let tf = 0
      for (const [f, w] of Object.entries(FIELD_WEIGHTS)) {
        const c = d.fields[f].get(term)
        if (c) tf += w * c
      }
      if (!tf) continue
      const termIdf = idf.get(term)
      if (!termIdf) continue
      const norm = K1 * (1 - B + B * (d.weightedLen / avgLen))
      score += qw * termIdf * (tf * (K1 + 1)) / (tf + norm)
      matched.push(term)
    }
    if (score > 0) {
      const labels = new Set()
      for (const t of matched) for (const l of q.labelsByTerm.get(t) ?? []) labels.add(l)
      scored.push({
        ...d.entry,
        score: Math.round(score * 100) / 100,
        matchedConcepts: [...labels].slice(0, 4),
        matchedTerms: matched.slice(0, 10),
      })
    }
  }
  // 少量人工校准的意图先验：词面检索对「写一个skill」「grill my plan」「会不会影响别的」这类短句
  // 容易把泛化词权重打散。先验只对点名的高价值技能乘一个温和系数，不改变召回集合，也不隐藏其它候选。
  const rawLower = String(query ?? '').toLowerCase()
  for (const prior of INTENT_PRIORS) {
    if (!prior.re.test(rawLower)) continue
    for (const h of scored) {
      const factor = prior.skills[h.name]
      if (factor) h.score = Math.round(h.score * factor * 100) / 100
    }
  }
  const boostMap = normalizeBoosts(boosts)
  let ranked = scored
  if (boostMap.size) {
    ranked = applyScoreBoosts(scored, boosts)
  }
  if (!boostMap.size) ranked.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  return ranked.slice(0, Math.max(1, Math.min(Number(limit) || 8, 50)))
}

// 意图先验表：正则 → { 技能名: 分数系数 }。只影响排序，不创造新候选；没有命中的技能保持原分。
const INTENT_PRIORS = [
  { re: /写.{0,4}(skill|技能)|(做|创建|改|编写|开发|设计).{0,6}(skill|技能)|技能(创作|编写|写作)/i, skills: { 'writing-for-agents': 2.0 } },
  { re: /grill|追问|拷问|质询|压力测试|挑.{0,4}毛病|挑刺|找盲点|挑战.{0,3}方案|反问我/, skills: { grilling: 1.5, 'grill-me': 1.3, 'grill-with-docs': 1.25 } },
  { re: /影响范围|影响面|影响别的|影响其他|爆炸半径|有什么风险|看看风险|风险大吗|会不会破坏|会不会坏|波及|连锁反应|会破坏/, skills: { 'blast-radius': 1.5 } },
  { re: /工单|拆票|票据|拆成可执行|拆成任务/, skills: { 'to-tickets': 1.35, 'to-spec': 1.15 } },
  { re: /代码.{0,8}(绕|乱|烂|差)|重新设计|重构|难维护|深模块|模块化/, skills: { 'improve-codebase-architecture': 1.3, 'codebase-design': 1.2 } },
  { re: /人味|去\s*ai\s*味|不像\s*ai|机器味|太模板|润色得自然/, skills: { 'humanize-text': 1.4, unslop: 1.15 } },
  { re: /通俗|讲明白|讲清楚|教我|搞懂|什么意思|说人话/, skills: { teach: 1.25, 'pstack-teach': 1.2 } },
]

function stripFrontmatter(text) {
  const m = /^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/.exec(text)
  return m ? text.slice(m[0].length) : text
}

/** 按名字定位 SKILL.md：先查索引，再扫本地根 */
export function resolveSkillFile(name, entries = []) {
  const rawName = String(name ?? '').trim()
  // 技能名是单段目录名：拒绝路径分隔符、..、空字节与绝对路径，杜绝 skillRoots 兜底被路径穿越（评审 M4）。
  if (!rawName || rawName === '.' || rawName === '..' || rawName.includes('..') || /[\\/\0]/.test(rawName) || path.isAbsolute(rawName)) return null
  const target = rawName.toLowerCase()
  if (!target) return null
  const hit = entries.find(e => (e.name ?? '').toLowerCase() === target && e.path)
  if (hit && safeRead(hit.path) !== null) return hit.path
  for (const root of skillRoots()) {
    const p = path.join(root, rawName, 'SKILL.md')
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
