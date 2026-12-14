# CI 与无真实环境复现（hermetic fixture）

从 0.5.0 起，仓库自带一个可离线生成的合成 HOME：里面有合成技能根 `~/.dsh/skills`、合成评测索引
`~/.dsh/skills-INDEX.json` / `.md` 和 fixture 标记 `.skill-router-fixture.json`。CI 与本地净环境复现都使用它，
不再依赖某台机器上的真实 `~/.dsh` 索引、已安装技能、`quarantine.json` 或 `upstreams.json`。

## 1. 为什么需要 fixture

原始测试里有三处会读真实用户环境：

| 测试 | 依赖 | fixture 如何满足 |
|---|---|---|
| `test/search.test.mjs` | `loadIndex()` 读到 >300 条索引；`gsap 滚动`、`a/b 测试`、`定价页`、`pptx`、`复利` 对照；`loadSkillBody('ab-test-setup')` 读真实技能正文 >500 字符 | 合成索引固定 360 条（31 个核心技能 + 填充条目），核心技能有 HOME 相对路径和磁盘上的良性 `SKILL.md`；`ab-test-setup` 正文超过 500 字符 |
| `test/eval.test.mjs` / `npm run eval` | 默认索引来自真实 `~/.dsh/skills-INDEX.json` | 合成索引覆盖 `tools/eval-routing.mjs` 最新 `EVAL_DATASET.clear[].expect` 里的全部技能名，并让 `vague` 查询存在候选；噪声/元噪声样本不写入索引 |
| `test/guard.test.mjs` 语料校准、`test/security-regressions.test.mjs` M7 | 扫描真实 `~/.dsh/skills` + `~/.agents/skills`；M7 复制真实索引测 pre-step 热路径 | 合成 `~/.dsh/skills` 只含良性技能，校准断言全部 `allow`、`warn=0`、`block=0`；M7 使用合成索引副本测热路径 |

`test/routing.test.mjs`、`test/store.test.mjs`、`test/watchdog.test.mjs`、`test/tools.test.mjs`、
`test/sources.test.mjs`（真实文件不存在时自动 SKIP）以及 `test/integration.test.mjs` 本来就在自建临时目录里运行。

## 2. 生成 fixture

要求 Node.js 24（与 CI 一致）。

```bash
# 生成到任意空目录 / 已有 fixture 标记的目录（任意操作系统）
node tools/make-fixture.mjs --out /path/to/fixture-home

# 重新生成仓库内可提交的示例夹具（改了评测集或概念表后执行并提交）
node tools/make-fixture.mjs --out test/fixtures/home
```

选项：`--out <dir>`（必填）、`--entries <n>`（默认 360，仅用于调试，小于 300 会导致规模断言失败）、`--help`。

生成物：

- `.dsh/skills-INDEX.json`：`schemaVersion: 3` 的 `groups[].skills[]` 文档，条目数 >= 360，内容确定、字节可复现。
  索引里的核心技能路径是 HOME 相对路径（`.dsh/skills/<name>/SKILL.md`），因此不同目录生成的索引完全一致，
  提交进仓库也不会夹带本机绝对路径。
- `.dsh/skills-INDEX.md`：同内容的 Markdown 索引。
- `.dsh/skills/<name>/SKILL.md`：核心合成技能（良性正文、`disable-model-invocation: true`）。填充条目
  `fixture-pad-001…` 只存在于索引中，没有磁盘文件，用于满足 `>300` 条的规模断言。
- `.skill-router-fixture.json`：夹具标记。生成器只会清理/覆盖自己拥有的 `.dsh/skills` 与两个索引文件；
  对**非空且没有该标记**的目录直接报错拒绝写入，避免误写真实 HOME。空的临时目录可以写入。

### 评测集变化时自动覆盖

`tools/make-fixture.mjs` 在运行时动态 `import('./eval-routing.mjs')` 读取 `EVAL_DATASET`：

- 任何带 `{ query, expect: string[] }` 形态的清晰样本（当前为 `clear`）都会把 `expect` 里的技能名加入合成索引，
  并把查询原文和 `lib/search.js` 的 `analyzeQuery(query)` 展开出的英文概念词写入这些技能的描述，因此
  `retrieval-feedback-engineer` 追加新技能/新中文口语样本后，只需重新生成夹具即可继续通过评测阈值。
- `vague` 查询若还没有出现在任何合成技能里，会按概念词重叠挂到最相关的合成技能上（保证不静默丢弃）。
- `noise` / `metaNoise` 永不写入合成索引；但夹具包含 `skill-router-ops`、`plugin-health-diagnostics` 等带
  “路由卡 / 插件 / 测试 / 检查 / 诊断”描述的真实风格技能，元对话噪声必须在词面有候选的前提下由路由的
  元噪声判定跳过，门禁才有意义。
- 手工技能同时覆盖 `search.test.mjs` 既有断言：`ab-test-setup`、`gsap-scrolltrigger`、`pricing-page`、
  `pptx-generator`、`test-driven-development`。

> 修改 `tools/eval-routing.mjs` 的评测集或 `lib/search.js` 的概念表后，请运行
> `node tools/make-fixture.mjs --out test/fixtures/home`。`test/ci.test.mjs` 会比对仓库内夹具与最新生成器输出，
> 不一致会失败并提示该命令。

## 3. 本地复现（临时 HOME，无真实 `~/.dsh`）

环境变量含义：

- `DSH_SKILL_ROUTER_HOME`：`lib/search.js`、`lib/guard.js` 等模块解析 `.dsh` 的 HOME。**必须在启动 node 前设置**（模块加载时读取）。
- `HOME` / `USERPROFILE`：让 `os.homedir()` 也指向合成 HOME；`guard.test.mjs` 的语料校准和
  `security-regressions.test.mjs` 的 M7 直接使用 `os.homedir()`。POSIX 覆盖 `HOME`，Windows 覆盖 `USERPROFILE`（同时设置两者最省事）。
- `DSH_SKILL_ROUTER_FIXTURE=1`：明确要求走 fixture 分支并输出 `fixture-explicit` / `fixture` 模式日志。

### PowerShell（Windows 示例，GitHub Actions windows-latest 等价流程）

```powershell
Set-Location <仓库根目录>
$fx = Join-Path ([IO.Path]::GetTempPath()) ("dsh-skill-router-fixture-" + [guid]::NewGuid().ToString("N"))
node tools/make-fixture.mjs --out $fx
$env:DSH_SKILL_ROUTER_HOME = $fx
$env:DSH_SKILL_ROUTER_FIXTURE = '1'
$env:HOME = $fx
$env:USERPROFILE = $fx

node test/ci.test.mjs   # 夹具契约 + 子进程净环境自测（npm test 集成后也会执行）
npm test                # 全量断言；eval/guard 输出 fixture 模式
npm run eval            # RESULT: PASS

# 测试完关闭该终端，或恢复 HOME/USERPROFILE/DSH_SKILL_ROUTER_HOME 后继续其它工作。
```

### bash（Linux / macOS / Git Bash，GitHub Actions ubuntu-latest 等价流程）

```bash
cd <repo-root>
FX=$(mktemp -d)
node tools/make-fixture.mjs --out "$FX"
env HOME="$FX" USERPROFILE="$FX" \
    DSH_SKILL_ROUTER_HOME="$FX" DSH_SKILL_ROUTER_FIXTURE=1 \
    node test/ci.test.mjs
env HOME="$FX" USERPROFILE="$FX" \
    DSH_SKILL_ROUTER_HOME="$FX" DSH_SKILL_ROUTER_FIXTURE=1 \
    npm test
env HOME="$FX" USERPROFILE="$FX" \
    DSH_SKILL_ROUTER_HOME="$FX" DSH_SKILL_ROUTER_FIXTURE=1 \
    npm run eval
rm -rf "$FX"
```

也可以直接用仓库内可提交夹具（与上面临时生成等价，但需保持与最新评测集同步）：

```bash
HOME="$PWD/test/fixtures/home" USERPROFILE="$PWD/test/fixtures/home" \
  DSH_SKILL_ROUTER_HOME="$PWD/test/fixtures/home" DSH_SKILL_ROUTER_FIXTURE=1 npm test
```

### 测试自身如何选择环境

- `test/eval.test.mjs`：
  1. 未强制 fixture，且当前 HOME（`DSH_SKILL_ROUTER_HOME || os.homedir()`）存在 `.dsh/skills-INDEX.json` → 默认测真实索引，
     输出 `eval mode: real`，原有全部门禁不变。
  2. 当前 HOME 带 `.skill-router-fixture.json` 且有索引 → 输出 `eval mode: fixture-explicit`，原有门禁照跑，
     并追加断言：索引来源位于该 HOME、fixture 标记存在、条目数 >= 360、`ab-test-setup/SKILL.md` 存在、
     `result.passed` 且 `failures` 为空。
  3. 当前 HOME 没有索引（或 `DSH_SKILL_ROUTER_FIXTURE=1` 但没有 fixture HOME）→ 在系统临时目录生成 fixture，
     输出 `eval mode: fixture-auto`，跑同一套门禁与 hermetic 断言，结束后清理临时目录；不会写入 HOME。
- `test/guard.test.mjs`：
  1. 未强制 fixture 且真实 `~/.dsh/skills` 或 `~/.agents/skills` 存在 → 照旧只读校准真实语料（`guard calibration mode: real`）。
  2. 真实技能根不存在，或 `DSH_SKILL_ROUTER_FIXTURE=1` → 在测试临时目录生成合成 HOME（`guard calibration mode: fixture`），
     扫描其合成技能根并断言 `block=0`、`warn=0`、全部 `allow`、未截断、技能数 >= 核心技能数，不再因“无真实语料”静默跳过。
- 单独完整跑 `npm test` 时，`test/search.test.mjs` 仍需要合成 HOME 作为索引来源；因此净环境复现请按上面的命令设置环境变量。

## 4. GitHub Actions

工作流位于 `.github/workflows/ci.yml`：

- 触发：每次 `push` 与 `pull_request`。
- 矩阵：`ubuntu-latest`、`windows-latest`，Node.js `24`（`fail-fast: false`）。
- 权限：仅 `contents: read`；不使用任何 secrets。
- 步骤：`actions/checkout@v4` → `actions/setup-node@v4`（Node 24，无 npm cache，因为仓库没有 lockfile）→
  `npm install --no-audit --no-fund`（无运行时依赖；仓库当前没有 `package-lock.json`，所以不用 `npm ci`）→
  在 `$RUNNER_TEMP` 生成合成 fixture HOME 并把环境写入 `GITHUB_ENV` → `node test/ci.test.mjs` → `npm test` → `npm run eval`。
- 测试与评测过程不调用真实网络：`make-fixture`、`ci.test.mjs` 及其 node 子进程只读写本地临时目录；
  `npm run eval` 只读合成索引。唯一的依赖安装步骤是 `npm install`（无依赖/无 audit/fund 请求）。

## 5. `test/ci.test.mjs` 覆盖什么

1. CLI `node tools/make-fixture.mjs --out <dir>` 生成可用合成 HOME。
2. 合成索引结构、360 条规模、唯一技能名、覆盖最新 `EVAL_DATASET.clear[].expect` 全部技能、HOME 相对路径、可被 `lib/search.loadIndex()` 加载；`ab-test-setup` 正文 >500 字符；既有 TDD/测试口语查询仍有候选；原始噪声零命中（含 `复利` 对照）。
3. 确定性：重复生成字节一致；不同输出目录生成相同索引与 Markdown。
4. 安全：拒绝写入非空且无 fixture 标记的目录，不删除其中的用户文件。
5. 净环境子进程（临时 HOME + fixture 环境）：`tools/eval-routing.mjs --json` 通过且来源在合成 HOME 内、Top1/Top3/跳过满门禁；`eval.test.mjs`（`fixture-explicit`）、`guard.test.mjs`（fixture 校准，合成技能全部 allow）、`search.test.mjs`、`security-regressions.test.mjs`（M7 热路径）全部通过。
6. 自动兜底：在空 HOME 且未设置 `DSH_SKILL_ROUTER_HOME`/`DSH_SKILL_ROUTER_FIXTURE` 时，`eval.test.mjs` 输出 `fixture-auto` 并通过且不往 HOME 写文件；`guard.test.mjs` 自动走合成语料校准并通过。
7. 仓库内 `test/fixtures/home` 与最新生成器输出逐字节/逐文件一致，防止评测集更新后忘记同步可提交夹具。

## 6. 残余限制

- 合成索引只保证当前评测集与既有测试的检索/澄清/路由断言；它不是真实技能语料，不能替代真实环境下的 Top1/Top3 质量观测。真实环境仍应单独跑一遍 `npm test` 与 `npm run eval`（默认 `real` 模式）。
- 填充条目（`fixture-pad-*`）只有索引记录，没有对应 `SKILL.md`；`load_skill` 对它们会按“未找到”处理。核心技能有真实文件。
- 夹具重建依赖 `EVAL_DATASET.clear[].expect` 保持 `{ query, expect: string[] }` 形态；若评测集引入全新的分组结构或需要检索某类真实技能正文，需同步扩展 `tools/make-fixture.mjs`。
- `test/sources.test.mjs` 对本机真实 `upstreams.json` 的只读校验在文件不存在时会明确 SKIP（本来就如此）；净环境下不覆盖该真实归因分支。
- 性能阈值（热路由/热加载 <50ms、pre-step median <50ms）在共享 CI runner 上理论上受机器抖动影响；合成索引仅 360 条、热路径实测约 1–3ms，余量较大，但极慢 runner 仍可能抖动。

## 7. 0.5.0 独立评审复审修复

- **M1 干净检出**：`index.js` 现在先动态导入宿主 `@deepseek-ai/dsh-tools`；只有在模块确实不存在时才退回 `lib/define-tool-shim.js`（最小 `defineTool` 归一化，仅用于无宿主包的测试/CLI）。DSH 运行时始终优先真宿主包，不把它写进 `dependencies`，避免 profile 顶层遮蔽宿主服务。`test/router05-regressions.test.mjs` 用无 `node_modules` 的临时副本子进程验证；Lead 还在无 `node_modules` 的整仓干净副本中跑完 `npm test`（244/244）。`npm install` 仍无需安装宿主包。
- **R1 行尾**：`.gitattributes` 固定 `test/fixtures/home/** -text`，避免 Windows `core.autocrlf=true` 在 checkout/`git archive` 时改写可提交夹具导致漂移误报；CI 的 windows-latest 与 Linux 都能保持夹具字节一致。
