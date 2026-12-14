// 最小单测：对真实索引跑检索与加载（无测试框架，失败即非零退出）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadIndex, clearIndexCache, searchEntries, loadSkillBody, indexStats } from '../lib/search.js'
import { routeTask, clarificationFor, renderRoutingCard } from '../lib/router.js'

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

const index = loadIndex()
console.log('index:', JSON.stringify(indexStats()))

check('索引已加载且条目数 > 300', () => {
  assert.ok(index.entries.length > 300, `只有 ${index.entries.length} 条`)
})

check('gsap 滚动 → 首位命中 gsap-scrolltrigger', () => {
  const hits = searchEntries(index.entries, 'gsap 滚动', 8)
  assert.equal(hits[0]?.name, 'gsap-scrolltrigger', `实际首位: ${hits[0]?.name}`)
})

check('a/b 测试 → 命中 ab-test-setup', () => {
  const hits = searchEntries(index.entries, 'a/b 测试', 10)
  assert.ok(hits.some(h => h.name === 'ab-test-setup'), `命中: ${hits.map(h => h.name).join(',')}`)
})

check('定价页 → 命中 pricing-page 或 pricing-strategy', () => {
  const hits = searchEntries(index.entries, '定价页', 10)
  assert.ok(hits.some(h => /^pricing-/.test(h.name)), `命中: ${hits.map(h => h.name).join(',')}`)
})

check('pptx → 至少一条命中', () => {
  assert.ok(searchEntries(index.entries, 'pptx', 8).length > 0)
})

check('复利（对照）→ 无金融计算类误命中', () => {
  const hits = searchEntries(index.entries, '复利', 8)
  assert.equal(hits.length, 0, `误命中: ${hits.map(h => h.name).join(',')}`)
})

check('loadIndex 缓存：按 mtime+size 失效、clearIndexCache 强制冷读、透传 sha256/trust、Markdown 兜底', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-cache-'))
  try {
    const jsonPath = path.join(tmp, 'skills-INDEX.json')
    const mdPath = path.join(tmp, 'skills-INDEX.md')
    const sha = 'a'.repeat(64)
    const doc = {
      groups: [{
        title: '工程',
        skills: [{
          name: 'alpha-skill', desc: 'debug alpha', path: path.join(tmp, 'alpha'), archived: true,
          headings: [], excerpt: 'debug root cause', sha256: sha, trust: 'trusted',
        }],
      }],
    }
    fs.writeFileSync(jsonPath, JSON.stringify(doc), 'utf8')
    clearIndexCache()
    const first = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.equal(first.entries.length, 1)
    assert.equal(first.entries[0].sha256, sha, 'sha256 未透传')
    assert.equal(first.entries[0].trust, 'trusted', 'trust 未透传')
    const second = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.equal(second.entries, first.entries, '缓存命中应复用同一 entries 数组')
    assert.equal(second.source, jsonPath)

    // 1) 只改 mtime（内容等长：trusted → unknown，size 不变）→ 必须失效
    doc.groups[0].skills[0].trust = 'unknown'
    const sizeBefore = fs.statSync(jsonPath).size
    const st0 = fs.statSync(jsonPath)
    fs.writeFileSync(jsonPath, JSON.stringify(doc), 'utf8')
    assert.equal(fs.statSync(jsonPath).size, sizeBefore, '该用例应保持文件大小不变')
    fs.utimesSync(jsonPath, st0.atime, new Date(st0.mtimeMs + 2000))
    const third = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.notEqual(third.entries, first.entries, 'mtime 变化后应重新加载')
    assert.equal(third.entries[0].trust, 'unknown')

    // 2) 只改 size（把 mtime 还原成与缓存记录相同）→ 仍必须失效
    const st3 = fs.statSync(jsonPath)
    doc.groups[0].skills[0].desc = 'debug alpha with a changed length'
    fs.writeFileSync(jsonPath, JSON.stringify(doc), 'utf8')
    fs.utimesSync(jsonPath, st3.atime, st3.mtime)
    const fourth = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.notEqual(fourth.entries, third.entries, 'size 变化后应重新加载')
    assert.equal(fourth.entries[0].desc, 'debug alpha with a changed length')

    // 3) clearIndexCache 后强制重新读盘（新数组）
    const cachedAgain = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.equal(cachedAgain.entries, fourth.entries)
    clearIndexCache()
    const afterClear = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.notEqual(afterClear.entries, fourth.entries, 'clearIndexCache 后应重新加载')

    // 4) 旧索引缺少 sha256/trust → 保留 null；JSON 缺失 → Markdown 兜底
    const oldDoc = { groups: [{ title: '工程', skills: [{ name: 'old-skill', desc: 'old style entry', path: path.join(tmp, 'old'), archived: true }] }] }
    fs.writeFileSync(jsonPath, JSON.stringify(oldDoc), 'utf8')
    const oldIdx = loadIndex({ indexJson: jsonPath, indexMd: mdPath })
    assert.equal(oldIdx.entries[0].sha256, null)
    assert.equal(oldIdx.entries[0].trust, null)
    fs.writeFileSync(mdPath, '# 索引\n\n### 工程（1）\n\n- `md-skill` — 来自 markdown 兜底\n  路径: `' + path.join(tmp, 'md') + '`\n', 'utf8')
    const mdIdx = loadIndex({ indexJson: path.join(tmp, 'missing.json'), indexMd: mdPath })
    assert.equal(mdIdx.entries[0]?.name, 'md-skill', `Markdown 兜底失败: ${JSON.stringify(mdIdx.entries)}`)
    assert.equal(mdIdx.entries[0].sha256, null)
    assert.equal(mdIdx.entries[0].trust, null)
    assert.ok(mdIdx.mtime > 0)
  } finally {
    clearIndexCache()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

check('loadIndex 冷/热耗时：热缓存复用 entries，平均 < 50ms', () => {
  clearIndexCache()
  const cold = []
  for (let i = 0; i < 5; i++) {
    clearIndexCache()
    const t0 = performance.now()
    loadIndex()
    cold.push(performance.now() - t0)
  }
  const warm = loadIndex()
  const hot = []
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now()
    const cur = loadIndex()
    hot.push(performance.now() - t0)
    if (i === 0) assert.equal(cur.entries, warm.entries, '热路径应复用同一 entries 数组')
  }
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length
  const coldAvg = avg(cold)
  const hotAvg = avg(hot)
  console.log(`[perf] loadIndex cold=${coldAvg.toFixed(2)}ms (avg of 5)  hot=${hotAvg.toFixed(3)}ms (avg of 200, cache hit)`)
  assert.ok(hotAvg < 50, `热加载平均 ${hotAvg.toFixed(3)}ms >= 50ms`)
  assert.ok(hotAvg < coldAvg, `热加载 ${hotAvg.toFixed(3)}ms 应快于冷加载 ${coldAvg.toFixed(2)}ms`)
  assert.equal(loadIndex().entries, warm.entries)
})

check('口语测试「我们来测试一下 / 跑测试 / 帮我测试一下这个功能」→ 不丢弃，进入路由并要求澄清', () => {
  for (const q of ['我们来测试一下', '跑测试', '帮我测试一下这个功能', '运行一下测试', '测试']) {
    const hits = routeTask(index.entries, q)
    assert.ok(hits.length > 0, `${q} 被静默丢弃了`)
    const c = clarificationFor(q)
    assert.equal(c?.needed, true, `${q} 未标记澄清`)
    const card = renderRoutingCard(index.entries.length, hits, { clarification: c })
    assert.ok(card.includes('先不要加载或执行任何技能') && card.includes('询问澄清'), `${q} 路由卡没有要求先询问`)
  }
})

check('具体测试需求「用 TDD 做功能 / 给函数写单元测试」→ 命中测试类技能且不要求澄清', () => {
  for (const q of ['用 TDD 做一个新功能', '帮我给这个函数写个单元测试', '为这个功能补一条回归测试']) {
    const hits = routeTask(index.entries, q)
    assert.ok(hits.some(h => /tdd|test-driven-development/.test(h.name)), `${q}: ${hits.map(h => h.name).join(', ')}`)
    assert.equal(clarificationFor(q), null, `${q} 不应要求澄清`)
  }
})

check('load_skill 能读已归档技能正文', () => {
  const res = loadSkillBody('ab-test-setup', { entries: index.entries })
  assert.equal(res.found, true)
  assert.ok(res.text.length > 500, `正文只有 ${res.text.length} 字符`)
  assert.ok(!res.text.startsWith('---'), 'frontmatter 未剥离')
})

check('load_skill 对不存在技能给出相近建议', () => {
  const res = loadSkillBody('gsap-scroltrigger', { entries: index.entries })
  assert.equal(res.found, false)
  assert.match(res.text, /相近|索引里有/)
})

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
