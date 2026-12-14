// @local/dsh-skill-router — 长尾技能的检索、加载、归档与提升（Host-only bundle）
//
// 解决的问题：技能被 `disable-model-invocation: true` 移出模型目录后，
// 模型既看不见它、也无法用内置 `skill` 工具加载（该工具要求 modelInvocable）。
// 工具面：
//   search_skills / load_skill          —— 检索与加载（不受 invocation 策略限制）
//   rebuild_skill_index                 —— 扫本地技能根重建索引（含来源归因）
//   archive_skills / restore_skills     —— 移出/放回模型目录，带账本可回滚
//   promote_skill / demote_skill        —— 提升到项目级 / 撤销
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { loadIndex, loadSkillBody, searchEntries } from './lib/search.js'
import { buildIndex } from './lib/indexer.js'
import { archiveSkills, restoreSkills, promoteSkill, demoteSkill } from './lib/manage.js'
import { extractUserTask, routeTask, renderRoutingCard, clarificationFor } from './lib/router.js'

const MAX_TEXT = 60000

function text(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

function cwdOf(exec) {
  return exec?.agent?.session?.header?.cwd ?? process.cwd()
}

/** 结果渲染：名字 + 族 + 来源 + 一行描述 + 路径 */
function formatResults(query, hits, total) {
  if (!hits.length) {
    return [
      `索引里没有匹配「${query}」的技能（索引共 ${total} 条）。`,
      '可以换关键词重试（中英文都试：如 ppt / 幻灯片 / slide；营销 / marketing），',
      '或判断确实不需要专门技能后，用通用能力完成。',
    ].join('\n')
  }
  const lines = [`匹配「${query}」：命中 ${hits.length} 条（索引共 ${total} 条）`, '']
  for (const h of hits) {
    const desc = (h.desc ?? '').replace(/\s+/g, ' ')
    const short = desc.length > 160 ? desc.slice(0, 157) + '...' : desc
    const src = h.source?.repo
      ? ` · 来源 ${h.source.repo}${h.source.ref ? '#' + h.source.ref : ''}${h.source.commit ? ' @' + h.source.commit.slice(0, 7) : ''}`
      : ''
    const why = Array.isArray(h.matchedConcepts) && h.matchedConcepts.length ? `［匹配：${h.matchedConcepts.slice(0, 3).join('、')}］` : ''
    lines.push(`- ${h.name}${h.family ? `（${h.family}）` : ''}${src}${why} — ${short || '(无描述)'}`)
    lines.push(`  路径: ${h.path || '(索引未记录路径)'}`)
  }
  lines.push('', '下一步：调用 load_skill(name) 读取正文，再按正文里的流程执行。')
  return lines.join('\n')
}

const OUTPUT_TEXT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', required: true } },
  },
  render: (_args, value) => text(value?.text),
}

export const inject = ['tools']

/** 自动路由注入的消息：沿用 user-role context 的形态，source 用插件自己的 kind（可持久化、其它消费者会忽略）。 */
function routingMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'skill-router-advice', form: 'context' },
  }
}

export function apply(ctx, config = {}) {
  const disposers = []
  const autoRoute = config?.autoRoute !== false
  const routeOptions = {
    max: Number.isFinite(config?.routeMaxCandidates) ? config.routeMaxCandidates : 3,
    ...(Number.isFinite(config?.minRouteScore) ? { minScore: config.minRouteScore } : {}),
    ...(Number.isFinite(config?.routeRelativeCutoff) ? { relativeCutoff: config.routeRelativeCutoff } : {}),
  }

  // ── 1. 检索 ──────────────────────────────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'search_skills',
    description:
      '检索本机的「长尾技能索引」：包含已从技能目录移出、模型平时看不见的技能（工程方法、需求澄清、调试、评审、测试、写作、PPT/幻灯片模板、网页前端、营销文案、生图、视频、设计系统等）。支持中英文关键词、概念扩展与模糊需求；命中后用 load_skill 读正文。任务到达时插件会自动检索并注入候选路由卡，本工具用于补充检索或换关键词重试。纯计算、常识问答、事实查询、单文件小改动、简单文本润色不要调用本工具。',
    parameters: {
      query: { type: 'string', required: true, description: '关键词，中英文均可，空格分隔多个词。例如 "gsap 滚动动画" 或 "ppt 幻灯片"。' },
      limit: { type: 'integer', description: '返回条数，默认 8，最大 50。' },
    },
    output: OUTPUT_TEXT,
    async execute(args) {
      const index = loadIndex()
      const hits = searchEntries(index.entries, args?.query ?? '', args?.limit ?? 8)
      const out = formatResults(String(args?.query ?? ''), hits, index.entries.length)
      return { text: out.length > MAX_TEXT ? out.slice(0, MAX_TEXT) : out }
    },
  })))

  // ── 2. 加载（不受 invocation 策略限制）────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'load_skill',
    description:
      '按技能名读取任意技能的正文（Markdown）。与内置 `skill` 工具的区别：本工具不受 "disable-model-invocation" 限制，因此能加载已归档到索引里的长尾技能。用法：先 search_skills 拿到名字，再调用本工具。',
    parameters: {
      name: { type: 'string', required: true, description: '技能名（kebab-case，与目录/索引里的 name 一致）。' },
      max_chars: { type: 'integer', description: '最多返回多少字符，默认 40000，下限 2000。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          found: { type: 'boolean', required: true },
          path: { type: 'string' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => text(value?.text),
    },
    async execute(args) {
      const index = loadIndex()
      const res = loadSkillBody(String(args?.name ?? ''), {
        entries: index.entries,
        maxChars: args?.max_chars ?? 40000,
      })
      const header = res.found
        ? `# 技能 ${args?.name}\n来源: ${res.path}\n资源目录: ${path.dirname(res.path)}\n\n` +
          '> 技能路由提示：若本技能要求用内置 skill 工具加载其他技能但失败，请改用 load_skill("<技能名>") 加载（已归档技能只能由 load_skill 读取）；相对资源路径以资源目录为基准。\n\n'
        : ''
      const out = header + res.text
      return {
        text: out.length > MAX_TEXT ? out.slice(0, MAX_TEXT) : out,
        found: res.found,
        ...(res.path ? { path: res.path } : {}),
        ...(res.found ? { truncated: res.truncated } : {}),
      }
    },
  })))

  // ── 3. 重建索引 ──────────────────────────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'rebuild_skill_index',
    description:
      '重建 ~/.dsh/skills-INDEX.json 与 .md：扫描本地技能根（~/.dsh/skills、~/.agents/skills），解析 frontmatter，把已归档（disable-model-invocation）技能分类收录，并从 dsh-skill-hub 的残留 sidecar 归因 repo/commit。装了/删了/改了技能之后调用一次即可，不需要外部脚本。',
    parameters: {
      include_catalog: { type: 'boolean', description: '为 true 时把「仍在模型目录里的技能」也收进索引；默认 false（只收长尾）。' },
    },
    output: OUTPUT_TEXT,
    async execute(args) {
      const stats = buildIndex({ onlyArchived: args?.include_catalog !== true })
      const lines = [
        `索引已重建：${stats.outJson}`,
        `扫描 ${stats.total} 个技能文件，收录 ${stats.indexed} 条（已归档），无效 ${stats.invalid} 个`,
        `来源归因：${stats.attributed} 条可追溯到上游仓库`,
        '',
        '按族：',
        ...stats.byFamily.map(f => `- ${f.title}: ${f.n}`),
      ]
      if (stats.invalidSamples.length) {
        lines.push('', '无效文件（缺 name/description/frontmatter，会被 DSH 忽略）：')
        for (const s of stats.invalidSamples) lines.push(`- ${s.name}: ${s.why}`)
      }
      return { text: lines.join('\n') }
    },
  })))

  // ── 4. 归档 ──────────────────────────────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'archive_skills',
    description:
      '把技能移出模型目录（不再占用每轮上下文），做法是给 SKILL.md 的 frontmatter 加一行 disable-model-invocation: true——文件不删，仍可用 load_skill 加载、也仍可 /名字 调用。每次归档都写入账本（含改前 hash），可用 restore_skills 精确回滚。插件自带的技能不在本地根里，无法归档。',
    parameters: {
      names: { type: 'string', required: true, description: '技能名，多个用逗号或空格分隔，例如 "html-ppt card-xiaohongshu"。' },
      reason: { type: 'string', description: '可选：为什么归档（只记录在返回里，便于以后复核）。' },
    },
    output: OUTPUT_TEXT,
    async execute(args) {
      const res = archiveSkills(args?.names)
      const lines = [`归档结果（${args?.reason ? '原因：' + args.reason + '；' : ''}账本 ${res.ledger}）`]
      for (const r of res.results) {
        lines.push(r.ok
          ? `- ${r.name}: ✓ ${r.already ? '本来已归档' : '已移出目录'} ${r.path ?? ''}`
          : `- ${r.name}: ✗ ${r.reason}`)
      }
      return { text: lines.join('\n') }
    },
  })))

  // ── 5. 恢复 ──────────────────────────────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'restore_skills',
    description:
      '把 archive_skills 归档过的技能放回模型目录（删掉那一行 disable-model-invocation）。会先用账本里的「改前 hash」校验文件：如果归档后文件被外部改动过，则拒绝覆盖并提示手工处理——不会吞掉你的编辑。',
    parameters: {
      names: { type: 'string', required: true, description: '技能名，多个用逗号或空格分隔。' },
    },
    output: OUTPUT_TEXT,
    async execute(args) {
      const res = restoreSkills(args?.names)
      const lines = [`恢复结果（账本 ${res.ledger}）`]
      for (const r of res.results) {
        lines.push(r.ok ? `- ${r.name}: ✓ 已放回目录 ${r.path ?? ''}` : `- ${r.name}: ✗ ${r.reason}`)
      }
      return { text: lines.join('\n') }
    },
  })))

  // ── 6. 项目级提升 ────────────────────────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'promote_skill',
    description:
      '把索引里的技能复制到 <项目根>/.dsh/skills/<name>，成为该项目专属技能：只在这个项目里进模型目录（自动可见），不再消耗全局上下文。目标已存在则拒绝；单个技能超过 2000 文件或 50MB 也会拒绝。可用 demote_skill 撤销。',
    parameters: {
      name: { type: 'string', required: true, description: '技能名。' },
      project_root: { type: 'string', description: '项目根目录；省略时用当前会话的工作目录。' },
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      const projectRoot = args?.project_root ?? cwdOf(exec)
      const res = promoteSkill(String(args?.name ?? ''), { projectRoot })
      return {
        text: res.ok
          ? `已提升：${res.name}\n从 ${res.from}\n到 ${res.dest}\n（${res.files} 个文件 / ${res.bytes} 字节；只在该项目进目录）`
          : `提升失败：${res.reason}`,
      }
    },
  })))

  // ── 7. 撤销提升 ──────────────────────────────────────────────────────────
  disposers.push(ctx.tools.register(defineTool({
    name: 'demote_skill',
    description:
      '撤销 promote_skill：删掉项目里那份复制品（只删账本记录过的、由本插件复制过去的那份），技能本身与全局状态不受影响。',
    parameters: {
      name: { type: 'string', required: true, description: '技能名。' },
      project_root: { type: 'string', description: '项目根目录；省略时用当前会话的工作目录。' },
    },
    output: OUTPUT_TEXT,
    async execute(args, exec) {
      const projectRoot = args?.project_root ?? cwdOf(exec)
      const res = demoteSkill(String(args?.name ?? ''), { projectRoot })
      return { text: res.ok ? `已撤销提升：${res.name}\n删除 ${res.removed}` : `撤销失败：${res.reason}` }
    },
  })))

  // ── 8. 任务到达时的自动路由：agent/pre-step 注入候选路由卡 ─────────────────
  // DSH 自己的 skill 目录只列 model-invocable（常驻）技能，模型不会主动想起已归档的长尾。
  // 这里在每条新的用户消息进入模型步骤前，自动检索索引并把 top 候选注入为 user-role context，
  // 让模型先 load_skill 再动手——把「被动工具」变成「主动路由」。
  if (autoRoute && typeof ctx.on === 'function') {
    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!decision || decision.kind !== 'enter') return decision
      try {
        const task = extractUserTask(payload?.messages)
        if (!task) return decision
        const index = loadIndex()
        if (!index.entries.length) return decision
        const hits = routeTask(index.entries, task, routeOptions)
        const clarification = clarificationFor(task)
        if (!hits.length && !clarification?.needed) return decision
        const advice = routingMessage(renderRoutingCard(index.entries.length, hits, { clarification }))
        return { ...decision, messages: [...decision.messages, advice] }
      } catch (error) {
        // 路由失败绝不能阻断正常对话：只记一条警告并放行。
        ctx.logger?.warn?.(`[dsh-skill-router] 自动路由失败（已忽略）：${String(error)}`)
        return decision
      }
    }))
  }

  // 启动自检
  try {
    const idx = loadIndex()
    if (!idx.source || !idx.entries.length) {
      ctx.logger?.warn?.('[dsh-skill-router] 索引为空或不存在：调用 rebuild_skill_index 重建')
    } else {
      ctx.logger?.info?.(`[dsh-skill-router] 索引就绪：${idx.entries.length} 条 / ${idx.source}`)
    }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-skill-router] 索引自检失败：${String(error)}`)
  }

  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* teardown 不抛 */ }
    }
  }
}
