// 反馈闭环单测：校验、原子持久化、历史有界、boost 规则（正负/抵消/clamp/最近窗口）、摘要与重置。
// 所有用例都把反馈写到 mkdtemp 临时 home/file，绝不触碰真实 ~/.dsh/skill-router/feedback.json。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  recordFeedback, loadFeedback, getBoosts, feedbackSummary, resetFeedback,
  feedbackFilePath, validateSkillName,
  FEEDBACK_VERSION, MAX_HISTORY, PER_SKILL_WINDOW, BOOST_STEP, MAX_ABS_BOOST,
} from '../lib/feedback.js'

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-feedback-'))
  try { return fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

check('feedbackFilePath：默认 ~/.dsh/skill-router/feedback.json，支持 home/file 覆盖', () => {
  withTmp((dir) => {
    assert.equal(feedbackFilePath({ home: dir }), path.join(dir, '.dsh', 'skill-router', 'feedback.json'))
    const custom = path.join(dir, 'custom', 'fb.json')
    assert.equal(feedbackFilePath({ home: dir, file: custom }), custom)
    assert.equal(feedbackFilePath({ file: path.join(dir, 'x.json'), home: dir }), path.join(dir, 'x.json'))
  })
})

check('recordFeedback 输入校验：技能名安全校验、helpful 必须布尔、reason/sessionId 类型；非法输入不落盘', () => {
  withTmp((dir) => {
    const opts = { home: dir }
    const file = path.join(dir, '.dsh', 'skill-router', 'feedback.json')
    for (const bad of [undefined, null, '', '   ', 123, {}, [], '../escape', 'a/b', 'a\\b', '..', '.hidden', 'foo..bar', 'a b', 'name\nline', 'x'.repeat(129)]) {
      assert.throws(() => validateSkillName(bad), /skill/i, `skill=${JSON.stringify(bad)} 应被拒绝`)
    }
    assert.throws(() => recordFeedback(null, opts), TypeError)
    assert.throws(() => recordFeedback('x', opts), TypeError)
    assert.throws(() => recordFeedback({ skill: '../etc/passwd', helpful: true }, opts), /skill/i)
    assert.throws(() => recordFeedback({ skill: '', helpful: true }, opts), /skill/i)
    for (const bad of [undefined, null, 1, 0, 'true', 'false', {}]) {
      assert.throws(() => recordFeedback({ skill: 'diagnosing-bugs', helpful: bad }, opts), /helpful/i, `helpful=${String(bad)} 应被拒绝`)
    }
    assert.throws(() => recordFeedback({ skill: 'diagnosing-bugs', helpful: true, reason: 42 }, opts), /reason/i)
    assert.throws(() => recordFeedback({ skill: 'diagnosing-bugs', helpful: true, sessionId: 42 }, opts), /sessionId/i)
    assert.equal(fs.existsSync(file), false, '非法输入不应创建 feedback.json')
    // 合法技能名：真实风格 kebab-case、下划线、点号、大小写、数字开头
    for (const ok of ['diagnosing-bugs', 'gsap-scrolltrigger', 'skill_v2', 'a.b-c_1', 'SkillName', '9lives']) {
      assert.equal(validateSkillName('  ' + ok + '  '), ok)
    }
  })
})

check('recordFeedback 持久化与原子写：写入字段齐全、大小写归一、无临时文件残留', () => {
  withTmp((dir) => {
    const opts = { home: dir }
    const file = path.join(dir, '.dsh', 'skill-router', 'feedback.json')
    const r1 = recordFeedback({ skill: 'diagnosing-bugs', helpful: true, reason: '  帮我定位了根因\n第二个原因  ', sessionId: 'sess-1' }, opts)
    assert.equal(r1.ok, true)
    assert.equal(r1.entry.skill, 'diagnosing-bugs')
    assert.equal(r1.entry.helpful, true)
    assert.equal(r1.entry.reason, '帮我定位了根因\n第二个原因')
    assert.equal(r1.entry.sessionId, 'sess-1')
    assert.equal(typeof r1.entry.ts, 'string')
    assert.ok(r1.boost > 0, `helpful 应为正 boost: ${r1.boost}`)
    assert.equal(r1.total, 1)
    assert.equal(r1.path, file)
    assert.equal(fs.existsSync(file), true)
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(doc.version, FEEDBACK_VERSION)
    assert.equal(doc.items.length, 1)
    assert.equal(doc.items[0].reason, '帮我定位了根因\n第二个原因')
    assert.ok(doc.updatedAt)
    // 同目录不应残留 .tmp / 锁文件
    const leftovers = fs.readdirSync(path.dirname(file)).filter(n => /\.tmp$|\.lock$/.test(n))
    assert.deepEqual(leftovers, [], `残留临时/锁文件: ${leftovers.join(', ')}`)

    // 大小写不同的同名技能合并统计；getBoosts 键统一小写
    const r2 = recordFeedback({ skill: 'Diagnosing-Bugs', helpful: false, reason: '不相关' }, opts)
    assert.equal(r2.total, 2)
    assert.equal(r2.boost, 0)
    assert.equal(r2.skill.total, 2)
    assert.equal(r2.skill.helpful, 1)
    assert.equal(r2.skill.notHelpful, 1)
    assert.equal(getBoosts(opts).has('diagnosing-bugs'), false, 'net=0 时不应出现在 boost 表')
    const r3 = recordFeedback({ skill: 'Humanize-Text', helpful: true }, opts)
    assert.equal(r3.boost, BOOST_STEP)
    assert.equal(getBoosts(opts).get('humanize-text'), BOOST_STEP)
    // 空 reason/sessionId 不写入字段
    const r4 = recordFeedback({ skill: 'prd', helpful: true, reason: '   ', sessionId: '' }, opts)
    assert.equal('reason' in r4.entry, false)
    assert.equal('sessionId' in r4.entry, false)
  })
})

check('boost 规则：helpful 正分 / not-helpful 负分 / 抵消 / clamp ±0.15 / 只看最近 20 条', () => {
  assert.equal(MAX_ABS_BOOST, 0.15)
  assert.equal(BOOST_STEP, 0.05)
  assert.equal(PER_SKILL_WINDOW, 20)
  withTmp((dir) => {
    const opts = { home: dir }
    for (let i = 0; i < 3; i++) recordFeedback({ skill: 'skill-positive', helpful: true }, opts)
    recordFeedback({ skill: 'skill-negative', helpful: false }, opts)
    let boosts = getBoosts(opts)
    assert.ok(boosts instanceof Map, 'getBoosts 应返回 Map')
    assert.equal(boosts.get('skill-positive'), 0.15) // 3 * 0.05
    assert.equal(boosts.get('skill-negative'), -0.05)

    // 抵消：再给 2 条 helpful → net 1 → +0.05
    recordFeedback({ skill: 'skill-negative', helpful: true }, opts)
    recordFeedback({ skill: 'skill-negative', helpful: true }, opts)
    assert.equal(getBoosts(opts).get('skill-negative'), 0.05)
    recordFeedback({ skill: 'skill-negative', helpful: true }, opts)
    assert.equal(getBoosts(opts).get('skill-negative'), 0.10)

    // clamp：10 条 helpful → +0.15 封顶
    for (let i = 0; i < 10; i++) recordFeedback({ skill: 'skill-cap', helpful: true }, opts)
    assert.equal(getBoosts(opts).get('skill-cap'), 0.15)
    // 20 条 not-helpful → -0.15 封底
    for (let i = 0; i < 20; i++) recordFeedback({ skill: 'skill-floor', helpful: false }, opts)
    assert.equal(getBoosts(opts).get('skill-floor'), -0.15)

    // 最近窗口：先 20 条 helpful，再 10 条 not-helpful → 最近 20 条 = 10 helpful + 10 not-helpful → net 0（虽历史累计 helpful 30）
    for (let i = 0; i < 20; i++) recordFeedback({ skill: 'skill-window', helpful: true }, opts)
    assert.equal(getBoosts(opts).get('skill-window'), 0.15)
    for (let i = 0; i < 10; i++) recordFeedback({ skill: 'skill-window', helpful: false }, opts)
    assert.equal(getBoosts(opts).has('skill-window'), false, '窗口内净分为 0 时 boost 应为 0')
    const summary = feedbackSummary(opts)
    const win = summary.skills.find(s => s.skill === 'skill-window')
    assert.equal(win.total, 30)
    assert.equal(win.helpful, 20)
    assert.equal(win.notHelpful, 10)
    assert.equal(win.boost, 0)
    for (const value of getBoosts(opts).values()) {
      assert.ok(value >= -MAX_ABS_BOOST && value <= MAX_ABS_BOOST, `boost 越界: ${value}`)
    }
  })
})

check('历史有界：写入按上界截断；loadFeedback 对既有文件也按 MAX_HISTORY 截断并过滤坏条目', () => {
  assert.equal(MAX_HISTORY, 500)
  withTmp((dir) => {
    const opts = { home: dir, maxHistory: 5 }
    const file = feedbackFilePath(opts)
    for (let i = 0; i < 8; i++) recordFeedback({ skill: `skill-${i}`, helpful: i % 2 === 0, reason: `r${i}` }, opts)
    const doc = loadFeedback(opts)
    assert.equal(doc.items.length, 5)
    assert.deepEqual(doc.items.map(it => it.skill), ['skill-3', 'skill-4', 'skill-5', 'skill-6', 'skill-7'])
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 5)
    assert.equal(loadFeedback({ file }).items.length, 5)
    assert.equal(loadFeedback({ file, maxHistory: 2 }).items.length, 2)
  })
  withTmp((dir) => {
    const file = path.join(dir, 'feedback.json')
    const items = []
    for (let i = 0; i < 620; i++) items.push({ skill: `skill-${i % 7}`, helpful: i % 2 === 0, ts: new Date(1700000000000 + i).toISOString() })
    items.push({ skill: '../bad', helpful: true, ts: 'x' }, { skill: 'ok', helpful: 'yes', ts: 'x' }, null)
    fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: 'x', items }), 'utf8')
    const doc = loadFeedback({ file })
    assert.equal(doc.items.length, MAX_HISTORY)
    assert.ok(doc.items.every(it => typeof it.helpful === 'boolean' && !String(it.skill).includes('..')))
    assert.equal(doc.items[doc.items.length - 1].ts, items[619].ts)
  })
})

check('loadFeedback 容错与 feedbackSummary 摘要；resetFeedback 幂等删除', () => {
  withTmp((dir) => {
    const opts = { home: dir }
    const file = feedbackFilePath(opts)
    assert.deepEqual(loadFeedback(opts), { version: FEEDBACK_VERSION, updatedAt: null, items: [] })
    assert.equal(getBoosts(opts).size, 0)
    const empty = feedbackSummary(opts)
    assert.equal(empty.total, 0)
    assert.equal(empty.helpful, 0)
    assert.equal(empty.notHelpful, 0)
    assert.equal(empty.helpfulRate, 0)
    assert.equal(empty.updatedAt, null)
    assert.equal(empty.path, file)
    assert.equal(empty.boostedSkills, 0)
    assert.deepEqual(empty.skills, [])
    assert.deepEqual(empty.recent, [])
    // 损坏 JSON → 空文档，不抛
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{not valid json', 'utf8')
    assert.deepEqual(loadFeedback(opts), { version: FEEDBACK_VERSION, updatedAt: null, items: [] })
    assert.equal(getBoosts(opts).size, 0)
    // reset 不存在/已损坏文件
    assert.equal(resetFeedback(opts).removed, true)
    assert.equal(fs.existsSync(file), false)

    for (let i = 0; i < 3; i++) recordFeedback({ skill: 'diagnosing-bugs', helpful: true, reason: `原因${i}` }, opts)
    recordFeedback({ skill: 'diagnosing-bugs', helpful: false }, opts)
    recordFeedback({ skill: 'prd', helpful: true }, opts)
    const s = feedbackSummary(opts)
    assert.equal(s.version, FEEDBACK_VERSION)
    assert.equal(s.total, 5)
    assert.equal(s.helpful, 4)
    assert.equal(s.notHelpful, 1)
    assert.equal(s.helpfulRate, 0.8)
    assert.equal(s.boostedSkills, 2)
    assert.equal(s.skills.length, 2)
    assert.equal(s.skills[0].skill, 'diagnosing-bugs')
    assert.equal(s.skills[0].total, 4)
    assert.equal(s.skills[0].helpful, 3)
    assert.equal(s.skills[0].notHelpful, 1)
    assert.equal(s.skills[0].boost, 0.1)
    assert.equal(s.skills[1].skill, 'prd')
    assert.equal(s.skills[1].boost, 0.05)
    assert.ok(Array.isArray(s.recent))
    assert.equal(s.recent.length, 5)
    assert.equal(s.recent[0].skill, 'prd', 'recent 应按时间倒序（最新在前）')
    assert.ok(s.updatedAt)
    // 摘要为纯 JSON 可序列化
    assert.equal(JSON.parse(JSON.stringify(s)).total, 5)
    // reset：删除文件、返回 removed=true，再调幂等 removed=false
    const r = resetFeedback(opts)
    assert.equal(r.ok, true)
    assert.equal(r.removed, true)
    assert.equal(fs.existsSync(file), false)
    assert.equal(resetFeedback(opts).removed, false)
    assert.equal(loadFeedback(opts).items.length, 0)
  })
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
