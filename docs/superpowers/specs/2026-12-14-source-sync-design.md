# 来源管理二阶段：远程技能来源同步、Ed25519 清单签名与运行时技能目录接入

- 日期：2026-12-14
- 模块：`lib/source-sync.js`（新）、`lib/sources.js`（扩展）、`test/source-sync.test.mjs`（新）、`test/sources.test.mjs`（仅增补）
- 范围：`sources.json` 的 `remoteSources`、托管根 `~/.dsh/skill-router/sources/<id>`、安全 git 暂存、扫描/差异、确认后原子安装、备份/回滚、Ed25519 清单签名、`sources-state.json`、宿主 `ctx.skills` 运行时目录接入
- 不在本模块写域：`index.js`、`package.json`、`README*`（接线与发布说明由 Lead 合入）

## 1. `sources.json`：`remoteSources` 定义

保留旧字段 `extraRoots` / `extraUserRoots` / `customRoots` / `userRoots` / `roots` 与 `disabledRoots` / `excludeRoots` / `ignoreRoots` / `disabled` / `disabledSources` 的语义不变；新增：

```json
{
  "version": 1,
  "remoteSources": [
    {
      "id": "team-skills",
      "repo": "https://github.com/example/skills.git",
      "ref": "main",
      "subdir": "skills",
      "trust": "trusted",
      "enabled": true,
      "publicKey": "302a300506032b6570032100…（hex / base64 / PEM）",
      "requireSignature": true
    }
  ]
}
```

- `id`（必填）：直接用作托管目录名；必须匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`，且不能是 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）。无效 id / 重复 id 不进入 `remoteSources`，错误记录在 `loadSourcesConfig().remoteSourceErrors`。
- `repo`（或别名 `url`）：git 仓库 URL 或本地路径。为空 → `INVALID_REPO`。
- `ref`（别名 `branch` / `tag`）：分支、tag、`refs/...` 或 40/64 位完整 commit；缺省（字段不存在）为 `HEAD`；显式空串视为无效 → `INVALID_REF`。
- `subdir`（可选）：仓库内组件子目录（技能目录的父目录）；缺省/`.` 表示仓库根。归一后不含 `.`/`..` 段。
- `trust`（可选，默认 `unknown`）：来源信任标签（如 `trusted` / `community` / `unknown`），小写归一；只写入状态，不替代扫描或签名校验。
- `enabled`（默认 `true`；`disabled: true` 等价于 `false`）：禁用后不纳入 `resolveUserRoots`，plan/apply 返回 `SOURCE_DISABLED`。
- `publicKey`（可选；别名 `public_key`）：Ed25519 公钥，支持 PEM 文本、PEM 文本的 base64、SPKI DER 的 base64/hex、原始 32 字节公钥的 base64/hex、`0x` 前缀 hex。
- `requireSignature`（默认 `false`；别名 `require_signature`）：为 `true` 时必须存在有效清单签名且 `publicKey` 已配置，否则拒绝安装。
- `remoteSources` 也接受 `{ "<id>": { ... } }` 映射形式。`writeDefaultSourcesConfig` 仍写旧模板（保持既有测试契约）。

## 2. 托管根与 `resolveUserRoots`

- 安装根固定为：`~/.dsh/skill-router/sources/<id>`（`managedSourceDir(home, id)`）；每个已安装技能是该目录下一层含 `SKILL.md` 的子目录。
- `resolveUserRoots(home, opts)` 在旧的默认根 + `extraRoots` 之后追加存在的托管根：
  - `enabled !== false` 的配置来源，其 `sources/<id>` 目录存在时纳入；
  - 未在 `remoteSources` 声明（或配置缺失/损坏）但 `sources/<id>` 目录已存在时也纳入，便于恢复已安装来源；配置里显式 `enabled:false` 的来源即使目录存在也不纳入；
  - 以规范化路径去重：`extraRoots` 已指向同一目录时保留先出现的 extra 根，不再追加托管根；默认根/extra 的旧行为与顺序不变；
  - 根对象：`{ id: 'source:<id>', remoteId: id, dir, scope: 'user', kind: 'managed', source: 'remote', enabled: true, exists: true, label }`；
  - `disabledRoots` 可按路径、`source:<id>`、`<id>`（remote id）或通配符禁用托管根；
  - `listSources` 返回同样的托管根（含 `skillCount`）并新增 `remoteSources` / `remoteSourceErrors` 字段。

## 3. 目录布局

```
~/.dsh/skill-router/
  sources.json
  sources-state.json                    # 全局状态：{ schemaVersion:1, updatedAt, sources: { <id>: state } }
  staging/<id>/                         # plan 的 git clone（含 .git；仅暂存）
  sources/<id>/<skillDir>/SKILL.md      # 已安装托管根（通过原子 rename 切换）
  sources/.incoming-<id>-<token>/       # apply 构建中的同卷临时目录（失败清理）
  backups/<id>/<backupId>/skills/       # 被替换的旧安装目录（原样 rename 而来）
  backups/<id>/<backupId>/state.json    # 被替换时的旧来源状态快照
  backups/<id>/.replaced-<token>/       # rollback 时移走的当前版本（取证用）
```

## 4. 安全 git 调用（`planSourceSync`）

1. `validateRemoteRepo`：非空字符串、≤4096、拒绝控制字符、拒绝以 `-` 开头（选项注入，trim 后判断）、拒绝 git remote helper 语法 `xxx::`（`ext::`/`fd::` 等会执行本地命令）、只允许 `https/http/ssh/git/file` scheme 与 `git@host:path`、本地路径及 Windows 盘符；拒绝 `javascript:` 等无 `//` 伪 scheme。
2. `validateRemoteRef`：拒绝空串、控制字符/空白、以 `-` 开头、`@`、首尾 `/`、`//`、`..`、`@{`、以 `.`/`.lock` 结尾、组件以 `.` 开头或以 `.lock` 结尾、git 禁用字符 `\ ~ ^ : ? * [ ]`。
3. `validateSubdir`：拒绝绝对路径（POSIX/Windows）、盘符、UNC、`:`、控制字符、任何 `..` 段；`.`/空段归一；解析到暂存仓库后再次用 `realpathSync` 确认组件目录在真实仓库根内（防符号链接越界），并拒绝指向 `.git`。
4. git 仅通过 `spawnSync(bin, args, { shell:false, windowsHide:true, encoding:'utf8', timeout, maxBuffer })` 调用；参数数组，不经 shell：
   - `git --version` 先探活；ENOENT → `GIT_UNAVAILABLE`（离线/缺 git 的明确错误）。
   - 克隆：`git -c advice.detachedHead=false -c protocol.ext.allow=never -c protocol.fd.allow=never clone --quiet --no-checkout -- <repo> <staging/<id>>`；不递归拉 submodule。
   - 解析 ref：`git -C <staging> rev-parse --verify --quiet --end-of-options <candidate>^{commit}`（尝试 ref、tag、`refs/remotes/origin/<ref>`、`origin/<ref>` 等）；失败清理 staging 并返回 `REF_NOT_FOUND`。
   - 检出：`git -c advice.detachedHead=false -C <staging> checkout --quiet --detach <resolved-commit>`，再用 `rev-parse HEAD` 读取完整 commit 并校验与解析值一致。
   - 环境：`GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=echo`、`GCM_INTERACTIVE=never`，避免交互卡死；可通过 `opts.gitPath` 覆盖 git 可执行文件（测试用）。
5. `planSourceSync({home, id?, configPath?, config?, source?, gitPath?})`：
   - 选源：显式 `source` > `id`（精确、唯一大小写不敏感回退）> 唯一启用来源；多来源省略 id → `SOURCE_AMBIGUOUS`；无 → `SOURCE_NOT_FOUND`；禁用 → `SOURCE_DISABLED`。
   - 失败返回 `{ok:false, code, error, ...}`，不抛异常；`staging` 仅在克隆成功后可残留（下一次 plan 会先清理）；不会写 `sources/<id>` 或状态。
   - 扫描组件根下**全部**含 `SKILL.md` 的一层技能目录（不跟随符号链接目录/链接的 `SKILL.md`）：frontmatter 用 `parseSkillFrontmatter`（`name` 缺失回退目录名，`valid/invalid` 记录但不因此阻断）；每个技能调用 `scanSkillDir(dir, name)` 得到 `verdict`（allow/warn/block）、`riskScore`、findings（截取前 24 条）；同时计算确定性内容哈希（见 §5）。
   - diff 对齐 key 为目录名 `dirName`：`added`（暂存有/旧状态无）、`removed`（旧状态有/暂存无）、`changed`（两者 `dirSha256` 不同）、`unchanged`；`commit.changed = previousCommit !== commit`。旧技能来自 `sources-state.json`；缺失但安装目录存在时扫描安装目录兜底。
   - 返回（成功 `ok:true`，即使有阻断项；`applicable = issues.length===0 && skills.length>0`）：
     `{ok, applicable, id, repo, ref, subdir, trust, commit, previousCommit, stagingDir, installedDir, skills[], scan:{total,allow,warn,block}, blocked[], warn[], diff:{commit,added,removed,changed,unchanged,counts}, manifest|null, manifestDigest|null, signature, issues[], warnings[]}`。
     技能项：`{name, dirName, relPath, description, valid, invalid, sha256, dirSha256, fileCount, totalBytes, symlinks, verdict, riskScore, findings[]}`。`issues` 目前可能含 `BLOCKED_SKILLS` / `SIGNATURE_REQUIRED` / `SIGNATURE_CONFIG` / `INVALID_PUBLIC_KEY` / `SIGNATURE_INVALID` / `MANIFEST_INVALID`。

## 5. 确定性内容哈希

`hashSkillDir(dir)`（`sha256` 字段）用于差异、清单绑定与状态：按相对路径排序，跳过 `.git`，文件记录 `sha256(内容)`，符号链接只记录链接目标不跟随；**文本文件（无 NUL）把 CRLF 归一为 LF** 后再哈希，避免 Windows `core.autocrlf` 检出导致同一提交的清单哈希漂移。`SKILL.md` 单独哈希也按 LF 归一（`sha256` 字段）。与 `fingerprintSkillDir`（基于 mtime、用于漂移检测）用途不同，清单/状态不使用 mtime。

## 6. 清单与 Ed25519 签名

### 6.1 清单位置与结构

查找顺序：组件根（`subdir` 目录）`skill-manifest.json`，不存在时回退仓库根 `skill-manifest.json`（monorepo 单清单）；签名可在清单内 `signature` 字段，或同位置分离文件 `skill-manifest.json.sig`（纯 base64、或 JSON `{ "signature": "..." }`）。

```json
{
  "schemaVersion": 1,
  "kind": "dsh-skill-source-manifest",
  "sourceId": "team-skills",
  "commit": "可选，仅信息字段（不参与与克隆 commit 的强制比较）",
  "subdir": "可选，出现时必须等于来源 subdir 的归一值",
  "skills": [
    { "name": "alpha", "dir": "alpha", "sha256": "<技能目录内容哈希>", "skillSha256": "<SKILL.md 哈希>" }
  ],
  "digest": "<sha256(canonicalJson(去掉 digest/signature/signatureAlgorithm 的清单))>",
  "signatureAlgorithm": "ed25519",
  "signature": "<base64(64 字节 Ed25519 签名)>"
}
```

- `canonicalJson(value)`：对象键递归按字典序排序、数组保序、忽略 `undefined` 的稳定 JSON。
- `buildManifest(input, opts?)`：`input` 可为组件目录路径（扫描一层技能）、技能数组、plan 结果/`{skills}` 对象、JSON 文本/文件路径；支持 `opts.sourceId|id`、`opts.commit`、`opts.subdir`。输出带 `digest` 的未签名清单；由目录扫描与由 plan 的 `skills` 构建结果一致（传 plan 结果会带 `commit`，因此显式指定同一字段时 digest 才相同）。
- `signManifest(manifest, privateKey)`：不修改入参；`privateKey` 支持 KeyObject、PKCS8 PEM、PEM 的 base64、PKCS8 DER（base64/hex）。缺失 `digest` 时自动计算；对「去掉 `signature`/`signatureAlgorithm` 的清单」的规范 JSON 执行 Ed25519 签名（`crypto.sign(null, payload, key)`，含 `digest` 字段），返回带 `signatureAlgorithm:'ed25519'` 与 `signature` 的新对象。
- `verifyManifestSignature(manifest, publicKey, opts?)`：`manifest` 支持对象、JSON 文本或路径；`opts.signature` 可传分离签名。返回 `{ok, valid, status, algorithm, digest, keyFingerprint?, reason?}`；`status ∈ verified | missing-signature | missing-public-key | invalid-public-key | invalid-signature | digest-mismatch | invalid-manifest | unsupported-algorithm`。先校验 `digest` 是否等于重算值（→ `digest-mismatch`），再验证签名；签名必须 base64 解码后恰好 64 字节。`normalizeEd25519PublicKey`/`normalizeEd25519PrivateKey` 强制 `asymmetricKeyType === 'ed25519'`，RSA/EC 等抛错。

### 6.2 应用时的强制规则

`evaluateComponentManifest` 同时校验清单格式、`digest`、`sourceId`（若声明必须等于来源 id）、`subdir`（若声明必须等于来源归一 subdir）、**清单 `skills` 与暂存内容完全一致**（目录集合、`sha256` 目录哈希、`skillSha256` 若声明）。任何清单存在但格式/摘要/绑定不符 → `MANIFEST_INVALID`（即使未配置签名）。

| 配置 | 清单/签名情况 | 结果 |
|---|---|---|
| `requireSignature:true` 且无 `publicKey` | 任意 | 拒绝 `SIGNATURE_CONFIG` |
| `publicKey` 非空但格式非法 | 任意 | 拒绝 `INVALID_PUBLIC_KEY` |
| `requireSignature:true` + 有效公钥 | 无清单 / 无签名（含 `.sig` 缺失） | 拒绝 `SIGNATURE_REQUIRED`，`signature.status='missing'` |
| 配置公钥（无论是否 require） | 有签名但验签失败/摘要漂移/格式错 | 拒绝 `SIGNATURE_INVALID`（`status` 为 `invalid-signature` 等） |
| 配置公钥，`requireSignature:false` | 清单存在但未签名 | 允许，`signature.status='unsigned'`, `verified:false` |
| 未配置公钥，`requireSignature:false` | 有签名但无法验证 | 允许，`signature.status='unverified'`, `verified:false`（不冒充已验证） |
| 未配置公钥，`requireSignature:false` | 无清单/无签名 | 允许，`manifest:null` / `status:'absent'` |
| 公钥匹配且摘要/内容绑定通过 | 有效签名 | `signature.status='verified'`, `verified:true`，记录 `digest` 与 `keyFingerprint` |

> 注意：`manifestDigest`/`manifest.digest` 只证明清单自身完整性；只有 `signature.verified:true` 才代表清单由配置公钥对应私钥签名且内容绑定通过。

## 7. `applySourceSync`：确认、拒绝、备份、原子切换、状态

`applySourceSync({home, id, confirmCommit?, configPath?, statePath?, gitPath?})`：

1. 找到来源并校验定义；读取 `staging/<id>` 的 `HEAD`（`STAGING_MISSING` / `GIT_UNAVAILABLE` / `GIT_FAILED`）。
2. `confirmCommit` 必填且必须严格等于 staged 完整 commit（大小写归一）：缺失 → `CONFIRM_REQUIRED`；不等 → `CONFIRM_MISMATCH`（旧安装保持不动）。
3. 重新解析组件目录、**重新扫描**暂存内容（不信任 plan 的缓存）：任何 `verdict === 'block'` → `BLOCKED_SKILLS`，返回 `blocked`/`blockedSkills`，旧安装、备份、状态都不动；空技能 → `NO_SKILLS`。
4. 重新执行清单/签名强制规则（`SIGNATURE_CONFIG` / `INVALID_PUBLIC_KEY` / `SIGNATURE_REQUIRED` / `SIGNATURE_INVALID` / `MANIFEST_INVALID`），失败不触碰旧安装。
5. 在 `sources/` 同卷创建 `.incoming-<id>-<token>/`，逐个复制技能目录（只复制普通文件与目录，跳过 `.git` 与符号链接，统计 `filesCopied`/`skippedSymlinks`）。
6. 若旧安装目录存在：`rename(old, backups/<id>/<backupId>/skills)`，写 `state.json` 旧状态快照（无旧状态时合成含旧技能清单的最小状态）；`backupId = <UTC时间戳>-<旧commit前8位>`，冲突追加序号。
7. `rename(incoming, sources/<id>)`。若备份或切换失败：把备份 `skills` rename 回安装目录（回滚），清理 incoming，返回 `BACKUP_FAILED`/`SWAP_FAILED`（`rolledBack:true`）。
8. 原子写 `sources-state.json`（`atomicWriteJson`：临时文件+fsync+rename，保留其它来源条目）：失败则删除新安装并把备份 `skills` rename 回，返回 `STATE_WRITE_FAILED`（旧状态文件未被破坏）。
9. 成功返回 `{ok:true, id, repo, ref, subdir, trust, commit, previousCommit, installedDir, backup|null, skills:[brief], diff, manifest, signature, state, stats:{scanned, skills, added, removed, changed, unchanged, allow, warn, block:0, filesCopied, skippedSymlinks}, warnings}`。

`sources-state.json` 单来源状态（`loadSourceState({home, id})` 返回该对象；省略 id 或 `loadSourceState(home)` 返回全量文档）：

```json
{
  "schemaVersion": 1,
  "id": "team-skills",
  "repo": "https://…",
  "ref": "main",
  "subdir": "skills",
  "trust": "trusted",
  "commit": "<完整 commit>",
  "previousCommit": "<旧 commit 或 null>",
  "installedDir": "…/sources/team-skills",
  "installedAt": "ISO 时间",
  "updatedAt": "ISO 时间",
  "skills": [{ "name": "alpha", "dirName": "alpha", "sha256": "…", "dirSha256": "…", "verdict": "allow", "riskScore": 0, "valid": true }],
  "manifest": { "present": true, "path": "skill-manifest.json", "digest": "…", "digestVerified": true, "skillsMatch": true, "signed": true, "signatureAlgorithm": "ed25519", "sourceId": "team-skills", "skills": [] },
  "manifestDigest": "…",
  "signature": { "required": true, "present": true, "verified": true, "status": "verified", "algorithm": "ed25519", "digest": "…", "keyFingerprint": "…" },
  "scan": { "total": 1, "allow": 1, "warn": 0, "block": 0 },
  "backup": { "id": "<backupId>", "dir": "…/backups/team-skills/<backupId>", "commit": "<旧 commit 或 null>", "createdAt": "ISO 时间" },
  "appliedAt": "ISO 时间"
}
```

## 8. `rollbackSource`

`rollbackSource({home, id, statePath?})`：

- 无 id → `ID_REQUIRED`；无该来源状态 → `NOT_INSTALLED`；`state.backup` 为空、备份目录/`skills` 不存在或记录的备份路径越出 `backups/<id>` → `NO_BACKUP`/`INVALID_BACKUP`。
- 把当前安装目录 rename 到 `backups/<id>/.replaced-<token>`（保留取证）；把 `backups/<id>/<backupId>/skills` rename 回 `sources/<id>`；读取备份内 `state.json`（缺失时合成最小状态），写回 `sources-state.json` 并附加 `restoredAt`、`restoredFromCommit`。失败时反向 rename 恢复当前位置与备份。
- 成功返回 `{ok:true, id, restoredCommit, fromCommit, installedDir, restoredState, replacedBackupDir}`。备份内保存的是应用前的完整状态，因此若旧版本本身还有更早备份，可继续 `rollbackSource` 回退到更早版本；`NO_BACKUP` 表示已到最早可恢复点。

## 9. 导出 API（`lib/source-sync.js`）

- 同步主流程：`planSourceSync(input) → plan`、`applySourceSync(input) → result`、`rollbackSource(input) → result`、`loadSourceState(input?, maybeId?)`、`sourcesStatePath(opts?)`。
- 清单/签名：`buildManifest(input, opts?)`、`computeManifestDigest(manifest)`、`canonicalJson(value)`、`signManifest(manifest, privateKey)`、`verifyManifestSignature(manifest, publicKey, opts?)`、`normalizeEd25519PublicKey(input)`、`normalizeEd25519PrivateKey(input)`、`hashSkillDir(dir)`。
- 安全校验：`validateRemoteRepo(repo)`、`validateRemoteRef(ref)`、`validateSubdir(subdir)`。
- 运行时技能目录：`collectRuntimeSkills(skillsService, opts?)`（async）、`createManagedSkillsProvider(opts?)`、`registerManagedSkillsProvider(skillsService, opts?)`。
- 常量：`SOURCES_STATE_FILENAME='sources-state.json'`、`MANIFEST_FILENAME='skill-manifest.json'`、`MANIFEST_SIGNATURE_FILENAME='skill-manifest.json.sig'`、`MANIFEST_KIND`。
- `lib/sources.js` 新增：`isValidRemoteId(id)`、`managedSourceDir(home, id)`、`managedSourcesRoot(home)`；`loadSourcesConfig` 返回 `remoteSources`/`remoteSourceErrors`；`listSources` 返回 `remoteSources`/`remoteSourceErrors` 且 `roots` 含托管根。

预期失败全部以 `{ok:false, code, error, ...}` 返回（不抛异常）；已观察到的主要 code：`SOURCE_NOT_FOUND`、`SOURCE_AMBIGUOUS`、`SOURCE_DISABLED`、`INVALID_ID`、`INVALID_REPO`、`INVALID_REF`、`INVALID_SUBDIR`、`SUBDIR_NOT_FOUND`、`SUBDIR_ESCAPE`、`GIT_UNAVAILABLE`、`GIT_FAILED`、`REF_NOT_FOUND`、`STAGING_MISSING`、`CONFIRM_REQUIRED`、`CONFIRM_MISMATCH`、`BLOCKED_SKILLS`、`NO_SKILLS`、`SIGNATURE_CONFIG`、`INVALID_PUBLIC_KEY`、`SIGNATURE_REQUIRED`、`SIGNATURE_INVALID`、`MANIFEST_INVALID`、`BACKUP_FAILED`、`SWAP_FAILED`、`STATE_WRITE_FAILED`、`NO_BACKUP`、`NOT_INSTALLED`、`ID_REQUIRED`、`ROLLBACK_FAILED`、`INTERNAL`。

## 10. `index.js` 最小接线（建议 / Lead 已接入的契约）

```js
import { planSourceSync, applySourceSync, rollbackSource, registerManagedSkillsProvider } from './lib/source-sync.js'
// apply 阶段（可选技能服务；真实 DSH 桌面有 @deepseek-ai/dsh-skill）：
try {
  const skills = ctx.skills ?? (typeof ctx.get === 'function' ? ctx.get('skills') : null)
  if (skills?.registerProvider) {
    managed = registerManagedSkillsProvider(skills, { home })
    disposers.push(managed.dispose)
  }
} catch (e) { ctx.logger?.warn?.(String(e)) }
// sync_skill_sources:
//   action=plan     → planSourceSync({ home, id })；向用户展示 commit/diff/blocked/签名状态；
//   action=apply    → applySourceSync({ home, id, confirmCommit: args.confirm_commit })，成功后 managed?.invalidate?.() 并 rebuild
//   action=rollback → rollbackSource({ home, id })，成功后 managed?.invalidate?.() 并 rebuild
```

`sync_skill_sources` 工具实参 `confirm_commit` 对应 `applySourceSync` 的 `confirmCommit`；工具返回结构直接使用 `plan.ok/code/error/id/commit/previousCommit/diff.counts/issues/warn/warnings/applicable/stagingDir/repo/ref/subdir/trust` 与 `apply.ok/stats/backup/blocks`。`inject` 若在宿主版本中拿不到未声明的 `ctx.skills`，可改为 `ctx.inject(['skills'], ...)` 或把 `'skills'` 加入插件 `inject`（Lead 决定；本模块不依赖注入成功，失败只跳过运行时 provider）。

## 11. 运行时技能目录接入调研（真实 DSH 安装实证）

调查对象：当前桌面安装 `C:\Users\81521\AppData\Local\Programs\DeepSeek Harness\resources\app.asar` 内 `dsh/node_modules/@deepseek-ai/*`（本次解包副本位于工作区 `.tmp/dsh-extract`，仅用于只读分析），以及 profile `~/.dsh/profiles/desktop`。

### 11.1 宿主 `ctx.skills` 能力（可用）

- `@deepseek-ai/dsh-skill/src/index.ts`（编译产物 `lib/index.js`）：
  - `SkillRegistry extends Service`，`super(ctx, 'skills')`（L377-398），模块声明 `declare module '@deepseek-ai/cordis' { interface Context { skills: SkillRegistry } }`（L304-307）→ 插件在 `apply(ctx)` 内可通过 `ctx.skills`（Cordis 服务注入/可选获取）访问。
  - `SkillSummary`（L64-82）含 `name, description, whenToUse?, invocation: {modelInvocable,userInvocable}, source, provider, resourceBase?, path?`；`path` 是「provider 提供的绝对指令文件路径，虚拟技能可缺省」。
  - `SkillCatalogSnapshot`（L252-257）`{ skills: SkillSummary[], complete: boolean }`；`snapshot(options)`（L504-512）返回它，`list(options)`（L492-494）等价于 `.snapshot().skills`。**snapshot/list 只有元数据，不含正文**。
  - `SkillDefinition extends SkillSummary` 增加 `content: string`（L94-100，「Markdown instruction body after any provider-specific metadata removal」）；`get(name, options)`（L523-540）返回当前 provider 加载的完整定义，包含 `content` 与 `path`；`options` 支持 `cwd, host?, signal?, scope?`（`SkillViewOptions` L130-133、`SkillLookupOptions` L110-122）。
  - 注册扩展点：`registerProvider(create)`（L411-449）注册 `SkillProvider { name, list(options), get(candidate, options) }`（接口 L268-288）；`register(skill)`（L460-481）注入内存运行时技能（`SkillRegistration` 省略 invocation/provider，可带 `content/path/resourceBase`）。自定义 provider 名不能为保留名 `runtime`。
- `@deepseek-ai/dsh-tool-skill/src/index.ts`（模型技能工具）实证消费同一 API：`ctx.skills.list(lookup)`（L175-193）、`ctx.skills.get(name, lookup)` 取 `skill.content`（L228-237）、`ctx.skills.snapshot(lookup)` 过滤 modelInvocable（L256-260）→ 我们注册的 provider 与内置 skill 工具共享同一目录。
- `@deepseek-ai/dsh-skill-filesystem/src/index.ts`：内置 `filesystem` provider，`inject = ['skills']`（L76-77），`ctx.skills.registerProvider(...)`（L160-174）；配置 `customSkillDirs?: string[]`（L80-120，默认 `[]`），`roots()` 把 `customSkillDirs` 归为 `source:'custom', rank:CUSTOM_RANK(300)`，排在默认用户根 `~/.dsh/skills`（rank 400）与 `~/.agents/skills`（rank 500）之前（L363-390，rank 常量 L59-71；README L44-56 排名表）。profile 的 `cordis.yml` 是空补丁根、`cordis.patch.yml` / `package.json` 未显式配置 `skill-filesystem` 或 `customSkillDirs`（grep 无命中）→ 默认文件系统 provider 不会扫描 `~/.dsh/skill-router/sources/<id>`。

### 11.2 结论与已交付适配

1. **能提供路径与正文**：`ctx.skills.snapshot({cwd})` 提供摘要与（文件系统 provider 的）`path`；`ctx.skills.get(name, {cwd})` 提供正文 `content` 与 `path/resourceBase`。无需解析 asar 或读取私有实现。
2. `collectRuntimeSkills(skillsService, {cwd?, includeContent?=true, signal?, scope?})`：异步读取 `snapshot` 后逐个 `get`，返回 `{ok, complete, count, skills:[{name, desc, description, whenToUse?, path, content|null, source, provider, invocation, resourceBase?, contentError?}]}`；缺服务/`snapshot` 抛错返回 `{ok:false, code:'SKILLS_UNAVAILABLE', skills:[]}`，单个 `get` 抛错记录在 `contentError` 不中断整表。适用于把运行时目录（内置/运行时/其它 provider 技能）喂给索引、路由或诊断，而不重复做文件读取。
3. `createManagedSkillsProvider({home, configPath?, name='skill-router-sources', rank=350, control?})` 与 `registerManagedSkillsProvider(skillsService, opts)`：实现 `SkillProvider` 契约，把 `resolveUserRoots` 的 `kind==='managed'` 托管根暴露给宿主模型技能目录；`list()` 仅列有效 frontmatter 且 `scanSkillDir` 非 `block` 的技能（archived 技能 `modelInvocable:false`），`get()` 重新校验真实路径位于当前托管根内、frontmatter 名称一致、静态扫描非 block，返回去 frontmatter 的 `content` + `path` + `resourceBase`。`registerManagedSkillsProvider` 返回 `{dispose, invalidate}`（`invalidate()` 调 `control.invalidate()`，Lead 在 apply/rollback 后调用）；缺 `registerProvider` 抛 `TypeError`。
4. 备选（无需 provider 代码）：在 DSH 配置中把每个托管根目录加入 `@deepseek-ai/dsh-skill-filesystem` 的 `customSkillDirs`（rank 300，同名时高于默认用户根 400/500）；但动态增删来源需要改宿主配置。因此本模块采用动态 provider：`rank=350` 位于项目根（100/200）与 `custom`（300）之后、`user-dsh`（400）之前，同名时优先于普通用户根技能，并保持不写宿主配置。

## 12. 测试与验证

- `node test/source-sync.test.mjs`：**14/14 passed**（全部使用本地临时 `git init -c user.name/email` 仓库与临时 home，不联网）：
  1. plan 本地夹具：clone/ref/commit、扫描 allow/warn、diff 新增、不写安装/状态、inline source；
  2. apply 未 plan / 缺 confirm / 错 confirm 拒绝；正确 confirm 安装、stats、state 字段、托管根被 `resolveUserRoots`/`listSources` 纳入、首次 rollback `NO_BACKUP`；
  3. 更新 diff 新增/删除/变更/未变、旧版本备份内容与旧 state、rollback 恢复文件与 state、再次安装后可 rollback 备份链；
  4. block 技能（prompt injection）拒绝且旧安装/状态/备份不变；首次 block 不创建安装/状态；
  5. 恶意 repo（`-` 注入、控制字符、`ext::`/`fd::`、ftp/javascript scheme）与恶意 ref/空 ref 在校验阶段拒绝且不创建 staging；
  6. subdir `..`/绝对路径/盘符/UNC/冒号/`..\`/缺失/`.git` 拒绝；合法嵌套 subdir 仅安装子目录技能；
  7. `buildManifest` 目录与 plan skills 一致、canonicalJson、`signManifest` 不改入参、`verifyManifestSignature` 支持 PEM / PEM base64 / DER base64 / raw hex / raw base64 / KeyObject / 私钥 PEM base64、错误公钥/篡改内容/篡改 digest/篡改签名/缺签名/缺公钥/坏公钥/非 Ed25519、detached 签名、缺 digest 自动补；
  8. 签名清单通过（PEM 与 hex 公钥）state 记录 manifest digest 与 verified；无公钥时状态 `unverified`；配置公钥但未签名 `unsigned`；
  9. `requireSignature` 缺清单 → `SIGNATURE_REQUIRED`；缺公钥 → `SIGNATURE_CONFIG`；旧签名+改技能 → `MANIFEST_INVALID` 保留旧版本；错误私钥 → `SIGNATURE_INVALID` 保留旧版本；正确重签可升级；sourceId 错拒绝；坏公钥 `INVALID_PUBLIC_KEY`；
  10. 仓库根清单 + subdir 绑定 + `.sig` 分离签名通过；
  11. 缺 git 可执行文件（`gitPath` 指向不存在路径）plan/apply `GIT_UNAVAILABLE` 旧版本保留；不存在 repo `GIT_FAILED` 保留；ref 支持 tag / 完整 commit / 分支 `feature/x`；单源省略 id、多源 `SOURCE_AMBIGUOUS`、不存在/禁用/`REF_NOT_FOUND`、state 损坏容错；
  12. `collectRuntimeSkills`：snapshot+get 返回 path+content、includeContent:false 不调用 get、get 抛错记录 `contentError`、缺服务/异常 `SKILLS_UNAVAILABLE`；
  13. `createManagedSkillsProvider` list/get 托管根技能、archived 标记、block 技能过滤、路径越界/名称不符拒绝、`registerManagedSkillsProvider` 返回 dispose/invalidate。

  （实际共 14 个 check：上面按主题合并列出。）
- `node test/sources.test.mjs`：**18/18 passed**（原 16 个断言组全部保留且通过，新增 `remoteSources` 归一化/无效 id/重复 id 与托管根纳入/去重/enabled/disabledRoots/extraRoots/旧行为）。
- 回归：原仓库其余测试由 Lead 集成后全量 `npm test` 复核。

## 13. 残余风险与后续建议

1. **完整克隆成本**：当前 clone 不带 `--depth`（为支持任意 commit ref 与本地夹具），大仓库会完整下载历史；后续可对分支/tag 启用浅克隆并保留 commit ref 的全量回退。暂存目录不会自动 GC，可定期清理 `staging/<id>`。
2. **git 外部配置**：仍可能受用户全局 git config（`url.insteadOf`、credential helper、代理）影响；已禁用交互提示与 `ext::`/`fd::` 协议、不拉 submodule（避免递归钩子）。git 本身仍是受信系统工具；缺 git 时明确 `GIT_UNAVAILABLE`。
3. **静态扫描非沙箱**：`scanSkillDir` 是规则扫描，混淆/分片/编码载荷可能漏检；block 拦截不等于安全证明，签名与来源信任是补充而非替代。warn 技能会安装并在 state 标记，需人工关注。
4. **符号链接**：扫描拒绝跟随越界链接；安装复制时跳过技能目录内所有符号链接（`stats.skippedSymlinks`），若技能依赖内部相对符号链接会丢失该链接；清单绑定看到的是暂存目录（链接目标哈希），安装后目录可能不含链接；这是保守安全取舍，可在后续白名单化内部相对链接。
5. **Windows 原子切换**：Node 无跨目录原子交换；流程是 `rename(old→backup)` + `rename(incoming→installed)`，极短窗口内安装目录不存在；失败会回滚。并发 apply/rollback 未加跨进程锁，建议同一来源串行；状态文件用 `atomicWriteJson`。
6. **备份保留策略**：rollback 只恢复上一备份，且 `backups/<id>/.replaced-*` 会保留被替换的当前版本用于取证，不会自动清理，长期占用磁盘；多级回滚依赖旧状态中的 `backup` 指针。
7. **签名私钥保管**：`signManifest` 仅提供测试/发布工具 helper；私钥生成、离线保管、密钥轮换与吊销不在本模块范围。`publicKey` 支持多种编码，但不做证书链/CA 校验。
8. **运行时 provider 缓存**：DSH `SkillRegistry` 会按 cwd 缓存完成的 catalog；apply/rollback 后必须调用 `registerManagedSkillsProvider` 返回的 `invalidate()`（Lead 已接线）才能让已缓存目录立即看到新技能；未注入 `ctx.skills` 的宿主会静默跳过运行时 provider，仍可通过 `resolveUserRoots`/索引路径检索（`load_skill` 读文件）。
9. **frontmatter 非法/无 SKILL.md 的目录**：无 `SKILL.md` 的目录不视为技能；非法 frontmatter 会安装并记录 `valid:false`，DSH 文件系统 provider 自身会忽略并告警；索引器 `parseSkillFrontmatter` 同样忽略 invalid。可在后续策略中改为阻断/跳过。
