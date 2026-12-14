// 来源管理单测：全部在临时 home/cwd 夹具里运行，不触碰真实 ~/.dsh 配置与索引。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  loadSourcesConfig,
  resolveUserRoots,
  resolveProjectRoots,
  listSources,
  loadUpstreamAttribution,
  writeDefaultSourcesConfig,
  normalizeRepoSlug,
} from '../lib/sources.js'

const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }) }
  catch (error) { results.push({ name, ok: false, why: String(error?.message ?? error) }) }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-router-sources-'))
let seq = 0
function freshDir(label = 'case') {
  const dir = path.join(tmpRoot, `${++seq}-${label}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function writeSources(home, docOrRaw) {
  const dir = path.join(home, '.dsh', 'skill-router')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'sources.json')
  fs.writeFileSync(file, typeof docOrRaw === 'string' ? docOrRaw : JSON.stringify(docOrRaw, null, 2), 'utf8')
  return file
}
function writeUpstreams(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8')
  return file
}
function addSkill(root, name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture skill ${name}\ndisable-model-invocation: true\n---\n\n# ${name}\n`, 'utf8')
  return path.join(dir, 'SKILL.md')
}

const PSTACK_COMMIT = '0a7e681e52d45436846fd182ca728e7d5b5f7435'
const MATT_COMMIT = 'dc4eb4d7e5e8c7a6720fb10d7823984ad11b49bf'
const OLD_SIDECAR_COMMIT = '1111111111111111111111111111111111111111'
function upstreamFixture() {
  return {
    pstack: {
      repo: 'https://github.com/cursor/plugins',
      subdir: 'pstack',
      commit: PSTACK_COMMIT,
      installedAt: '2026-12-14T13:54:09.112Z',
      version: '0.15.51',
      names: ['architect', 'reflect', 'swarm', 'why', 'pstack-tdd', 'pstack-teach'],
      renamed: { tdd: 'pstack-tdd', teach: 'pstack-teach' },
    },
    mattpocock: {
      repo: 'https://github.com/mattpocock/skills',
      commit: MATT_COMMIT,
      installedAt: '2026-12-14T13:54:09.112Z',
      version: '1.3.2',
      names: ['ask-matt', 'tdd', 'teach', 'triage', 'grill-me', 'matt-research'],
      renamed: { research: 'matt-research' },
    },
  }
}

try {
  // 1. 缺失配置 → 默认值 + 默认用户根
  check('缺失 sources.json：容错返回默认配置与两个默认用户根', () => {
    const home = freshDir('missing-home')
    const cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, false)
    assert.equal(cfg.exists, false)
    assert.equal(cfg.error, 'missing')
    assert.equal(cfg.path, path.join(home, '.dsh', 'skill-router', 'sources.json'))
    assert.deepEqual(cfg.extraUserRoots, [])
    assert.deepEqual(cfg.disabledRoots, [])
    assert.deepEqual(cfg.disabledSources, [])

    const roots = resolveUserRoots(home)
    assert.deepEqual(roots.map(r => r.id), ['user-dsh', 'user-agents'])
    assert.equal(roots[0].dir, path.join(home, '.dsh', 'skills'))
    assert.equal(roots[1].dir, path.join(home, '.agents', 'skills'))
    for (const r of roots) {
      assert.equal(r.scope, 'user')
      assert.equal(r.exists, false)
      assert.equal(r.enabled, true)
    }
    fs.mkdirSync(path.join(home, '.dsh', 'skills'), { recursive: true })
    assert.equal(resolveUserRoots(home)[0].exists, true)
  })

  check('缺失配置/缺失 upstreams 时 listSources 不抛错并给出诊断', () => {
    const home = freshDir('missing-list-home')
    const cwd = freshDir('missing-list-cwd')
    const listed = listSources({ home, cwd })
    assert.equal(listed.home, path.resolve(home))
    assert.equal(listed.cwd, path.resolve(cwd))
    assert.equal(listed.configOk, false)
    assert.equal(listed.configExists, false)
    assert.equal(listed.configError, 'missing')
    assert.deepEqual(listed.projectRoots, [])
    assert.deepEqual(listed.roots.map(r => r.id), ['user-dsh', 'user-agents'])
    assert.equal(listed.roots.every(r => r.skillCount === 0), true)
    assert.deepEqual(listed.upstreams, [])
    assert.equal(listed.attributionCount, 0)
  })

  // 2. 坏 JSON / 错误结构
  check('坏 JSON 与错误形状的 sources.json：容错回退默认根', () => {
    const home = freshDir('bad-config-home')
    writeSources(home, '{ this is not json')
    let cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, false)
    assert.equal(cfg.exists, true)
    assert.match(cfg.error, /invalid JSON/i)
    assert.deepEqual(cfg.extraUserRoots, [])
    assert.deepEqual(resolveUserRoots(home).map(r => r.id), ['user-dsh', 'user-agents'])

    for (const [raw, re] of [['[1,2,3]', /invalid shape/i], ['"text"', /invalid shape/i], ['null', /invalid shape/i]]) {
      writeSources(home, raw)
      cfg = loadSourcesConfig({ home })
      assert.equal(cfg.ok, false, raw)
      assert.match(cfg.error, re)
      assert.deepEqual(resolveUserRoots(home).map(r => r.id), ['user-dsh', 'user-agents'])
    }
    // 坏配置下 listSources 仍可用
    const listed = listSources({ home, cwd: freshDir('bad-config-cwd') })
    assert.equal(listed.configOk, false)
    assert.match(listed.configError, /invalid shape/i)
    assert.ok(listed.roots.length === 2)
  })

  // 3. 自定义用户级 roots：相对路径、~、标签、禁用项、ID 冲突、重复去重、优先级
  check('自定义用户级 roots：路径规范化、~/ 展开、enabled:false、ID 冲突与去重', () => {
    const home = freshDir('custom-home')
    fs.mkdirSync(path.join(home, '.dsh', 'skills'), { recursive: true })
    fs.mkdirSync(path.join(home, 'extraA'), { recursive: true })
    fs.mkdirSync(path.join(home, 'team'), { recursive: true })
    fs.mkdirSync(path.join(home, 'collide'), { recursive: true })
    fs.mkdirSync(path.join(home, 'off-root'), { recursive: true })
    writeSources(home, {
      version: 1,
      extraRoots: [
        './extraA/',
        { id: 'team-skills', path: '~/team', label: '团队技能', enabled: true },
        { id: 'off-root', path: '~/off-root', enabled: false },
        { id: 'user-dsh', path: '~/collide' },
        path.join(home, 'extraA', '.'),
      ],
      disabledRoots: ['user-agents'],
      disabledSources: ['legacy-upstream'],
    })
    const cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.exists, true)
    assert.equal(cfg.error, null)
    assert.equal(cfg.extraUserRoots.length, 4, JSON.stringify(cfg.extraUserRoots))
    const byId = new Map(cfg.extraUserRoots.map(r => [r.id, r]))
    assert.equal(byId.get('custom-extraa').dir, path.resolve(home, 'extraA'))
    assert.equal(byId.get('team-skills').dir, path.resolve(home, 'team'))
    assert.equal(byId.get('team-skills').label, '团队技能')
    assert.equal(byId.get('off-root').enabled, false)
    assert.equal(byId.get('user-dsh-2').dir, path.resolve(home, 'collide'))
    assert.deepEqual(cfg.disabledRoots, ['user-agents'])
    assert.deepEqual(cfg.disabledSources, ['legacy-upstream'])

    const roots = resolveUserRoots(home, { config: cfg })
    assert.deepEqual(roots.map(r => r.id), ['user-dsh', 'custom-extraa', 'team-skills', 'user-dsh-2'])
    assert.equal(roots[0].dir, path.resolve(home, '.dsh', 'skills'))
    assert.equal(roots[0].exists, true)
    assert.equal(roots[0].kind, 'default')
    assert.equal(roots[1].kind, 'extra')
    assert.equal(roots[1].exists, true)
    assert.equal(roots[1].scope, 'user')
    assert.equal(roots[2].exists, true)
    assert.equal(roots[3].exists, true)
    assert.equal(roots.some(r => r.id === 'user-agents' || r.id === 'off-root'), false)
    // 传 {home} 对象重载与不传 config 作用一致
    assert.deepEqual(resolveUserRoots({ home }).map(r => r.id), ['user-dsh', 'custom-extraa', 'team-skills', 'user-dsh-2'])
  })

  check('禁用 roots：按路径（含 ~）、通配符与全部禁用', () => {
    const home = freshDir('disabled-home')
    fs.mkdirSync(path.join(home, 'extraX'), { recursive: true })
    // 同时试用别名键 extraUserRoots / excludeRoots / disabledUpstreams
    writeSources(home, {
      extraUserRoots: ['~/extraX'],
      excludeRoots: ['~/.dsh/skills', path.join(home, 'extraX')],
      disabledUpstreams: ['pstack'],
    })
    let cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, true)
    assert.deepEqual(cfg.disabledSources, ['pstack'])
    assert.deepEqual(resolveUserRoots(home).map(r => r.id), ['user-agents'])
    assert.equal(cfg.disabledRoots[0], path.resolve(home, '.dsh', 'skills'))

    writeSources(home, { disabledRoots: ['user-*'] })
    assert.deepEqual(resolveUserRoots(home), [])
    writeSources(home, { disabledRoots: ['*'] })
    assert.deepEqual(resolveUserRoots(home), [])
    writeSources(home, { disabledRoots: ['user-dsh'], extraRoots: ['./extraX'] })
    assert.deepEqual(resolveUserRoots(home).map(r => r.id), ['user-agents', 'custom-extrax'])
  })

  check('loadSourcesConfig 支持 configPath / 内联 config / 字符串 home 重载', () => {
    const home = freshDir('override-home')
    const custom = path.join(home, 'custom-sources.json')
    fs.writeFileSync(custom, JSON.stringify({ extraRoots: ['~/extraX'] }), 'utf8')
    const cfg = loadSourcesConfig({ home, path: custom })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.path, path.resolve(custom))
    assert.equal(cfg.extraUserRoots[0].dir, path.resolve(home, 'extraX'))
    const inline = loadSourcesConfig({ home, config: { extraRoots: ['./inlineRoot'] } })
    assert.equal(inline.ok, true)
    assert.equal(inline.extraUserRoots[0].dir, path.resolve(home, 'inlineRoot'))
    const viaString = loadSourcesConfig(home)
    assert.equal(viaString.path, path.join(home, '.dsh', 'skill-router', 'sources.json'))
  })

  // 4. 项目级 roots
  check('项目级 roots：仅返回存在的 .dsh/.agents/.claude 目录', () => {
    const home = freshDir('project-home')
    const cwdA = freshDir('projA')
    addSkill(path.join(cwdA, '.dsh', 'skills'), 'alpha-skill')
    fs.mkdirSync(path.join(cwdA, '.agents', 'skills'), { recursive: true }) // 目录存在但无技能
    addSkill(path.join(cwdA, '.claude', 'skills'), 'claude-skill')

    const rootsA = resolveProjectRoots(cwdA, home)
    assert.deepEqual(rootsA.map(r => r.id), ['project-dsh', 'project-agents', 'project-claude'])
    assert.equal(rootsA[0].dir, path.join(path.resolve(cwdA), '.dsh', 'skills'))
    assert.equal(rootsA[0].scope, 'project')
    assert.equal(rootsA[0].exists, true)
    assert.equal(rootsA[2].dir, path.join(path.resolve(cwdA), '.claude', 'skills'))
    assert.equal(rootsA.every(r => path.isAbsolute(r.dir)), true)

    // 只有 .claude 存在 → 只返回 project-claude
    const cwdC = freshDir('projC')
    addSkill(path.join(cwdC, '.claude', 'skills'), 'only-claude')
    assert.deepEqual(resolveProjectRoots(cwdC, home).map(r => r.id), ['project-claude'])

    // .agents/skills 是文件不是目录 → 忽略
    const cwdD = freshDir('projD')
    fs.mkdirSync(path.join(cwdD, '.agents'), { recursive: true })
    fs.writeFileSync(path.join(cwdD, '.agents', 'skills'), 'not a dir', 'utf8')
    assert.deepEqual(resolveProjectRoots(cwdD, home), [])

    // 参数对象重载
    assert.deepEqual(resolveProjectRoots({ cwd: cwdC, home }).map(r => r.id), ['project-claude'])
    assert.deepEqual(resolveProjectRoots('', home), [])
  })

  check('项目隔离：listSources 只纳入当前 cwd 的项目根，不泄漏到其它项目', () => {
    const home = freshDir('iso-home')
    const cwdA = freshDir('iso-A')
    const cwdB = freshDir('iso-B')
    addSkill(path.join(cwdA, '.dsh', 'skills'), 'alpha-skill')
    addSkill(path.join(cwdA, '.claude', 'skills'), 'claude-skill')
    addSkill(path.join(cwdB, '.agents', 'skills'), 'beta-skill')

    const listA = listSources({ home, cwd: cwdA })
    assert.deepEqual(listA.projectRoots.map(r => r.id), ['project-dsh', 'project-claude'])
    assert.deepEqual(listA.projectRoots.map(r => r.skillCount), [1, 1])
    assert.equal(listA.roots[0].scope, 'project') // 项目级优先
    assert.equal(listA.roots[1].scope, 'project')
    assert.equal(listA.roots.some(r => r.dir.startsWith(path.resolve(cwdB) + path.sep)), false)
    assert.equal(listA.projectRoots.some(r => r.dir.includes('beta-skill')), false)
    assert.deepEqual(listA.userRoots.map(r => r.id), ['user-dsh', 'user-agents'])
    // roots 顺序 = 项目根 + 用户根
    assert.deepEqual(listA.roots.map(r => r.id), ['project-dsh', 'project-claude', 'user-dsh', 'user-agents'])

    const listB = listSources({ home, cwd: cwdB })
    assert.deepEqual(listB.projectRoots.map(r => r.id), ['project-agents'])
    assert.equal(listB.projectRoots[0].dir, path.join(path.resolve(cwdB), '.agents', 'skills'))
    assert.equal(listB.projectRoots[0].skillCount, 1)
    assert.equal(listB.projectRoots.some(r => r.dir.startsWith(path.resolve(cwdA) + path.sep)), false)
    // 默认用户根存在 skill 时也不受项目 cwd 影响
    addSkill(path.join(home, '.dsh', 'skills'), 'global-skill')
    const listB2 = listSources({ home, cwd: cwdB })
    assert.equal(listB2.userRoots[0].skillCount, 1)
    assert.equal(listB2.projectRoots.length, 1)
  })

  check('项目 roots 可被 sources.json 禁用（按 id、通配符、路径）', () => {
    const home = freshDir('proj-disable-home')
    const cwd = freshDir('proj-disable-cwd')
    addSkill(path.join(cwd, '.dsh', 'skills'), 'p-dsh')
    fs.mkdirSync(path.join(cwd, '.agents', 'skills'), { recursive: true })
    addSkill(path.join(cwd, '.claude', 'skills'), 'p-claude')

    writeSources(home, { disabledRoots: ['project-claude'] })
    assert.deepEqual(resolveProjectRoots(cwd, home).map(r => r.id), ['project-dsh', 'project-agents'])

    writeSources(home, { disabledRoots: [path.join(cwd, '.dsh', 'skills')] })
    assert.deepEqual(resolveProjectRoots(cwd, home).map(r => r.id), ['project-agents', 'project-claude'])

    writeSources(home, { disabledRoots: ['project-*'] })
    assert.deepEqual(resolveProjectRoots(cwd, home), [])

    writeSources(home, { disabledRoots: ['project'] })
    assert.deepEqual(resolveProjectRoots(cwd, home), [])
    assert.equal(listSources({ home, cwd }).projectRoots.length, 0)
  })

  // 5. 上游归因
  check('upstreams 归因：pstack/mattpocock 全部名称（含变体新名）→ repo slug + 完整 commit', () => {
    const home = freshDir('attr-home')
    const file = path.join(home, '.dsh', 'skill-router', 'upstreams.json')
    const doc = upstreamFixture()
    writeUpstreams(file, doc)
    // 旧 sidecar 放一个过期 commit，验证归因不读它
    fs.writeFileSync(path.join(home, '.dsh', 'dsh-skill-hub.json'), JSON.stringify({
      sources: [{ repo: 'https://github.com/cursor/plugins', ref: 'old-ref', commitSha: OLD_SIDECAR_COMMIT, skills: ['pstack-tdd'] }],
    }), 'utf8')

    const map = loadUpstreamAttribution(file, { home })
    assert.ok(map instanceof Map)
    assert.equal(map.size, 12, `实际 ${map.size}: ${[...map.keys()].join(',')}`)
    for (const name of doc.pstack.names) {
      const src = map.get(name)
      assert.ok(src, `pstack 名称缺失: ${name}`)
      assert.equal(src.repo, 'cursor/plugins')
      assert.equal(src.commit, PSTACK_COMMIT)
      assert.notEqual(src.commit, OLD_SIDECAR_COMMIT)
      assert.equal(src.ref, null)
      assert.equal(src.upstream, 'pstack')
      assert.equal(src.subdir, 'pstack')
      assert.equal(src.version, '0.15.51')
      assert.ok(!src.repo.includes('://') && !src.repo.includes('github.com'))
    }
    for (const name of doc.mattpocock.names) {
      const src = map.get(name)
      assert.ok(src, `mattpocock 名称缺失: ${name}`)
      assert.equal(src.repo, 'mattpocock/skills')
      assert.equal(src.commit, MATT_COMMIT)
      assert.equal(src.ref, null)
      assert.equal(src.upstream, 'mattpocock')
      assert.equal(src.subdir, undefined)
      assert.equal(src.version, '1.3.2')
    }
    // 变体改名后的新名指向各自上游；旧名 tdd/teach 归 mattpocock（不是 pstack）
    assert.equal(map.get('pstack-tdd').repo, 'cursor/plugins')
    assert.equal(map.get('pstack-tdd').commit, PSTACK_COMMIT)
    assert.equal(map.get('pstack-teach').repo, 'cursor/plugins')
    assert.equal(map.get('pstack-teach').commit, PSTACK_COMMIT)
    assert.equal(map.get('matt-research').repo, 'mattpocock/skills')
    assert.equal(map.get('matt-research').commit, MATT_COMMIT)
    assert.equal(map.get('tdd').repo, 'mattpocock/skills')
    assert.equal(map.get('teach').repo, 'mattpocock/skills')
    // 每次拿到的对象不共享可变引用
    map.get('architect').repo = 'mutated'
    assert.equal(map.get('reflect').repo, 'cursor/plugins')

    // 默认路径与对象参数重载
    assert.equal(loadUpstreamAttribution({ home }).size, 12)
    assert.equal(loadUpstreamAttribution(undefined, { home }).get('pstack-tdd').commit, PSTACK_COMMIT)
  })

  check('upstreams 归因容错：缺失/坏 JSON/数组/坏条目不抛错并跳过', () => {
    const home = freshDir('attr-bad-home')
    assert.equal(loadUpstreamAttribution(path.join(home, 'missing.json'), { home }).size, 0)
    assert.equal(loadUpstreamAttribution(undefined, { home }).size, 0)
    const file = path.join(home, 'upstreams.json')
    writeUpstreams(file, '{bad json')
    assert.equal(loadUpstreamAttribution(file, { home }).size, 0)
    writeUpstreams(file, '[]')
    assert.equal(loadUpstreamAttribution(file, { home }).size, 0)
    writeUpstreams(file, {
      badNull: null,
      badString: 'nope',
      noRepo: { names: ['a'] },
      noNames: { repo: 'o/r', commit: 'c', names: [] },
      emptyRepo: { repo: '', commit: 'c', names: ['b'] },
      disabledEntry: { repo: 'o/disabled', commit: 'c', names: ['disabled-skill'], disabled: true },
      good: {
        repo: 'https://github.com/Owner/Repo.git',
        commit: 'abc123',
        names: ['good'],
        renamed: { old: 'new-name' },
      },
    })
    const map = loadUpstreamAttribution(file, { home })
    assert.deepEqual([...map.keys()].sort(), ['good', 'new-name'])
    assert.equal(map.get('good').repo, 'Owner/Repo')
    assert.equal(map.get('good').commit, 'abc123')
    assert.equal(map.get('good').ref, null)
    assert.equal(map.get('new-name').repo, 'Owner/Repo')
    assert.equal(map.has('old'), false)
  })

  check('upstreams 同名冲突先到先得；repo URL 归一为 owner/repo', () => {
    const home = freshDir('attr-order-home')
    const file = path.join(home, 'upstreams.json')
    writeUpstreams(file, {
      first: { repo: 'https://github.com/x/first', commit: 'c1', names: ['dup'] },
      second: { repo: 'git@github.com:y/second.git', commit: 'c2', names: ['dup', 'other'] },
    })
    const map = loadUpstreamAttribution(file, { home })
    assert.equal(map.get('dup').repo, 'x/first')
    assert.equal(map.get('dup').commit, 'c1')
    assert.equal(map.get('other').repo, 'y/second')
    assert.equal(map.get('other').commit, 'c2')
    assert.equal(normalizeRepoSlug('https://github.com/cursor/plugins'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('https://github.com/cursor/plugins.git'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('https://github.com/cursor/plugins/'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('https://github.com/cursor/plugins/tree/main'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('git@github.com:cursor/plugins.git'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('git+https://github.com/cursor/plugins.git'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('ssh://git@github.com/cursor/plugins.git'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('cursor/plugins'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug('github.com/cursor/plugins'), 'cursor/plugins')
    assert.equal(normalizeRepoSlug(''), '')
  })

  check('disabledSources：禁用上游后归因与 listSources 生效', () => {
    const home = freshDir('disable-src-home')
    const file = path.join(home, '.dsh', 'skill-router', 'upstreams.json')
    writeUpstreams(file, upstreamFixture())
    writeSources(home, { disabledSources: ['mattpocock'] })
    const map = loadUpstreamAttribution(file, { home })
    assert.equal(map.size, 6)
    assert.equal(map.get('pstack-tdd').repo, 'cursor/plugins')
    assert.equal(map.has('matt-research'), false)
    assert.equal(map.has('tdd'), false)
    const listed = listSources({ home, cwd: freshDir('disable-src-cwd') })
    assert.equal(listed.upstreams.length, 2)
    const p = listed.upstreams.find(u => u.id === 'pstack')
    const m = listed.upstreams.find(u => u.id === 'mattpocock')
    assert.equal(p.disabled, undefined)
    assert.equal(p.repo, 'cursor/plugins')
    assert.equal(p.commit, PSTACK_COMMIT)
    assert.equal(p.nameCount, 6)
    assert.equal(m.disabled, true)
    assert.equal(m.repo, 'mattpocock/skills')
    assert.equal(listed.attributionCount, 6)
    assert.deepEqual(listed.disabledSources, ['mattpocock'])

    // 按 repo slug / 完整 URL 也能禁用
    writeSources(home, { disabledSources: ['https://github.com/cursor/plugins'] })
    const map2 = loadUpstreamAttribution(file, { home })
    assert.equal(map2.has('pstack-tdd'), false)
    assert.equal(map2.has('matt-research'), true)
    assert.equal(map2.size, 6)
    // config:false 可显式忽略 sources.json 的禁用（仍过滤 disabled 条目）
    writeSources(home, { disabledSources: ['pstack', 'mattpocock'] })
    assert.equal(loadUpstreamAttribution(file, { home }).size, 0)
    assert.equal(loadUpstreamAttribution(file, { home, config: false }).size, 12)
  })

  // 6. writeDefaultSourcesConfig 与端到端 listSources
  check('writeDefaultSourcesConfig：创建模板、不覆盖已有文件、overwrite 才重置', () => {
    const home = freshDir('default-config-home')
    const file = path.join(home, '.dsh', 'skill-router', 'sources.json')
    let res = writeDefaultSourcesConfig({ home })
    assert.equal(res.ok, true)
    assert.equal(res.written, true)
    assert.equal(res.path, file)
    assert.equal(fs.existsSync(file), true)
    let cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.exists, true)
    assert.deepEqual(cfg.extraUserRoots, [])
    assert.deepEqual(cfg.disabledRoots, [])
    assert.deepEqual(cfg.disabledSources, [])
    const template = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(template, { version: 1, extraRoots: [], disabledRoots: [], disabledSources: [] })

    const marker = { version: 1, extraRoots: ['~/keep-me'], disabledRoots: ['user-agents'] }
    fs.writeFileSync(file, JSON.stringify(marker), 'utf8')
    res = writeDefaultSourcesConfig({ home })
    assert.equal(res.ok, true)
    assert.equal(res.written, false)
    assert.equal(res.reason, 'exists')
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), marker)

    res = writeDefaultSourcesConfig({ home, overwrite: true })
    assert.equal(res.ok, true)
    assert.equal(res.written, true)
    cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, true)
    assert.deepEqual(cfg.extraUserRoots, [])

    // 自定义路径
    const custom = path.join(home, 'nested', 'custom.json')
    res = writeDefaultSourcesConfig({ home, path: custom })
    assert.equal(res.ok, true)
    assert.equal(res.written, true)
    assert.equal(fs.existsSync(custom), true)
    assert.equal(loadSourcesConfig({ home, path: custom }).ok, true)
  })

  check('listSources 汇总：自定义根/禁用根/上游状态一致且不改动任何文件', () => {
    const home = freshDir('list-all-home')
    const cwd = freshDir('list-all-cwd')
    addSkill(path.join(home, '.dsh', 'skills'), 'global-one')
    addSkill(path.join(home, 'extraRoot'), 'extra-one')
    addSkill(path.join(home, 'extraRoot'), 'extra-two')
    addSkill(path.join(cwd, '.dsh', 'skills'), 'project-one')
    writeSources(home, {
      extraRoots: [{ id: 'my-extra', path: '~/extraRoot' }],
      disabledRoots: ['user-agents'],
    })
    writeUpstreams(path.join(home, '.dsh', 'skill-router', 'upstreams.json'), upstreamFixture())
    const before = fs.readFileSync(path.join(home, '.dsh', 'skill-router', 'sources.json'), 'utf8')
    const listed = listSources({ home, cwd })
    assert.equal(listed.configOk, true)
    assert.equal(listed.configError, null)
    assert.deepEqual(listed.roots.map(r => r.id), ['project-dsh', 'user-dsh', 'my-extra'])
    const counts = Object.fromEntries(listed.roots.map(r => [r.id, r.skillCount]))
    assert.deepEqual(counts, { 'project-dsh': 1, 'user-dsh': 1, 'my-extra': 2 })
    assert.deepEqual(listed.projectRoots.map(r => r.id), ['project-dsh'])
    assert.deepEqual(listed.userRoots.map(r => r.id), ['user-dsh', 'my-extra'])
    assert.equal(listed.upstreams.length, 2)
    assert.equal(listed.attributionCount, 12)
    assert.equal(listed.upstreamsPath, path.join(home, '.dsh', 'skill-router', 'upstreams.json'))
    assert.equal(listed.extraUserRoots.length, 1)
    assert.equal(listed.extraUserRoots[0].dir, path.resolve(home, 'extraRoot'))
    assert.equal(fs.readFileSync(path.join(home, '.dsh', 'skill-router', 'sources.json'), 'utf8'), before)
  })

  // 6b. remoteSources（0.5.0 来源管理二阶段）：形状归一 + 有效 id 校验 + 托管根自动纳入
  check('remoteSources 归一化：repo/url、ref 默认 HEAD、enabled、publicKey/requireSignature；无效 id 记录错误', () => {
    const home = freshDir('remote-config-home')
    writeSources(home, {
      version: 1,
      remoteSources: [
        {
          id: 'team', url: 'https://example.invalid/team.git', ref: 'v1.2.3', subdir: 'skills/',
          trust: 'Trusted', enabled: true, publicKey: 'abc123', requireSignature: true,
        },
        { id: 'off', repo: 'https://example.invalid/off.git', enabled: false },
        { id: 'bad id', repo: 'https://example.invalid/bad.git' },
        { id: '..', repo: 'https://example.invalid/dotdot.git' },
        { id: 'team', repo: 'https://example.invalid/dup.git' },
        null,
      ],
    })
    const cfg = loadSourcesConfig({ home })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.remoteSources.length, 2)
    assert.equal(cfg.remoteSources[0].id, 'team')
    assert.equal(cfg.remoteSources[0].repo, 'https://example.invalid/team.git')
    assert.equal(cfg.remoteSources[0].ref, 'v1.2.3')
    assert.equal(cfg.remoteSources[0].subdir, 'skills/')
    assert.equal(cfg.remoteSources[0].trust, 'trusted')
    assert.equal(cfg.remoteSources[0].enabled, true)
    assert.equal(cfg.remoteSources[0].publicKey, 'abc123')
    assert.equal(cfg.remoteSources[0].requireSignature, true)
    assert.equal(cfg.remoteSources[1].id, 'off')
    assert.equal(cfg.remoteSources[1].ref, 'HEAD')
    assert.equal(cfg.remoteSources[1].enabled, false)
    assert.equal(cfg.remoteSources[1].trust, 'unknown')
    assert.equal(cfg.remoteSources[1].requireSignature, false)
    assert.equal(cfg.remoteSourceErrors.length, 4)
    assert.ok(cfg.remoteSourceErrors.some(e => /invalid id/.test(e.error)))
    assert.ok(cfg.remoteSourceErrors.some(e => /duplicate id/.test(e.error)))

    // 对象映射形式也接受（id 取自键）
    const mapped = loadSourcesConfig({ home, config: { remoteSources: { alpha: { repo: 'https://example.invalid/a.git' } } } })
    assert.equal(mapped.remoteSources.length, 1)
    assert.equal(mapped.remoteSources[0].id, 'alpha')
    assert.equal(mapped.remoteSources[0].enabled, true)
    // 缺失/坏 JSON 时 remoteSources 为空且不抛错
    const empty = loadSourcesConfig({ home: freshDir('remote-bad-home') })
    assert.deepEqual(empty.remoteSources, [])
    assert.deepEqual(empty.remoteSourceErrors, [])
  })

  check('resolveUserRoots 自动纳入已安装托管根 sources/<id>：存在才纳入、去重、尊重 enabled/disabledRoots/旧 extraRoots', () => {
    const home = freshDir('managed-roots-home')
    // 先无配置、无目录：只有两个默认根（旧行为不变）
    assert.deepEqual(resolveUserRoots(home).map(r => r.id), ['user-dsh', 'user-agents'])
    // 手工放置一个已安装托管目录（无配置也要纳入）
    const manualDir = path.join(home, '.dsh', 'skill-router', 'sources', 'manual')
    addSkill(manualDir, 'manual-skill')
    let roots = resolveUserRoots(home)
    assert.deepEqual(roots.map(r => r.id), ['user-dsh', 'user-agents', 'source:manual'])
    const manualRoot = roots.find(r => r.id === 'source:manual')
    assert.equal(manualRoot.dir, manualDir)
    assert.equal(manualRoot.kind, 'managed')
    assert.equal(manualRoot.source, 'remote')
    assert.equal(manualRoot.remoteId, 'manual')
    assert.equal(manualRoot.exists, true)
    assert.equal(manualRoot.scope, 'user')
    // 配置声明但目录不存在的来源不纳入
    writeSources(home, {
      version: 1,
      remoteSources: [
        { id: 'team', repo: 'https://example.invalid/team.git' },
        { id: 'off', repo: 'https://example.invalid/off.git', enabled: false },
        { id: 'missing', repo: 'https://example.invalid/missing.git' },
      ],
      extraRoots: [{ id: 'team-alias', path: '~/.dsh/skill-router/sources/team' }],
      disabledRoots: ['user-agents'],
    })
    fs.mkdirSync(path.join(home, '.dsh', 'skill-router', 'sources', 'team'), { recursive: true })
    fs.mkdirSync(path.join(home, '.dsh', 'skill-router', 'sources', 'off'), { recursive: true })
    addSkill(path.join(home, '.dsh', 'skill-router', 'sources', 'team'), 'team-skill')
    addSkill(path.join(home, '.dsh', 'skill-router', 'sources', 'off'), 'off-skill')
    roots = resolveUserRoots(home)
    const ids = roots.map(r => r.id)
    assert.ok(ids.includes('source:manual'))
    assert.ok(!ids.includes('source:off'), 'enabled:false 的来源不应纳入')
    assert.ok(!ids.includes('source:missing'), '目录不存在的来源不应纳入')
    assert.ok(!ids.includes('user-agents'))
    // extraRoots 指向同一目录时只保留先出现的（extra 别名），不重复
    assert.equal(ids.filter(id => ['team-alias', 'source:team'].includes(id)).length, 1)
    assert.equal(ids.includes('team-alias'), true)
    const listed = listSources({ home, cwd: freshDir('managed-roots-cwd') })
    assert.deepEqual(listed.remoteSources.map(r => r.id), ['team', 'off', 'missing'])
    const teamRoot = listed.userRoots.find(r => r.id === 'team-alias' || r.id === 'source:team')
    assert.equal(teamRoot.skillCount, 1)
    // disabledRoots 可按 source:<id>、remote id 或路径禁用托管根
    writeSources(home, { disabledRoots: ['source:manual', 'team'] })
    roots = resolveUserRoots(home)
    assert.ok(!roots.some(r => r.id === 'source:manual'))
    assert.ok(!roots.some(r => r.id === 'source:team' || r.id === 'team-alias'))
    writeSources(home, { disabledRoots: [path.join(home, '.dsh', 'skill-router', 'sources', 'manual')] })
    assert.ok(!resolveUserRoots(home).some(r => r.id === 'source:manual'))
    // config 对象重载也带 managed 根
    const cfg = loadSourcesConfig({ home })
    assert.ok(Array.isArray(cfg.remoteSources))
  })

  // 7. 真实 upstreams.json（存在时只读校验；不存在则跳过）
  const realUpstreams = path.join(os.homedir(), '.dsh', 'skill-router', 'upstreams.json')
  let realDoc = null
  try { realDoc = JSON.parse(fs.readFileSync(realUpstreams, 'utf8')) } catch { realDoc = null }
  if (realDoc) {
    check('真实 upstreams.json：每个上游的每个名称都归因到 slug + 当前 commit（含 pstack-tdd/pstack-teach/matt-research）', () => {
      const isolatedHome = freshDir('real-attr-home')
      const map = loadUpstreamAttribution(realUpstreams, { home: isolatedHome, config: false })
      const entries = Object.entries(realDoc).filter(([, v]) => v && typeof v === 'object' && typeof v.repo === 'string' && Array.isArray(v.names))
      assert.ok(entries.length >= 2, '真实 upstreams.json 应至少有 pstack 与 mattpocock')
      for (const [id, entry] of entries) {
        const slug = normalizeRepoSlug(entry.repo)
        assert.ok(slug && !slug.includes('://') && !slug.includes('github.com'), `${id}: repo 未归一 (${slug})`)
        for (const name of entry.names) {
          const src = map.get(name)
          assert.ok(src, `${id} 的技能未归因: ${name}`)
          assert.equal(src.repo, slug, `${name} repo`)
          assert.equal(src.commit, entry.commit, `${name} commit`)
          assert.equal(src.upstream, id)
        }
      }
      for (const name of ['pstack-tdd', 'pstack-teach']) {
        assert.ok(map.has(name), `缺少 ${name}`)
        assert.equal(map.get(name).repo, 'cursor/plugins')
        assert.equal(map.get(name).commit, realDoc.pstack.commit)
      }
      assert.ok(map.has('matt-research'))
      assert.equal(map.get('matt-research').repo, 'mattpocock/skills')
      assert.equal(map.get('matt-research').commit, realDoc.mattpocock.commit)
    })
  } else {
    console.log('SKIP  真实 upstreams.json 不存在，跳过真实语料只读校验')
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

const failed = results.filter(r => !r.ok)
console.log(results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.why}`).join('\n'))
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
