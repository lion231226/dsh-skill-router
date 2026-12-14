# 设置页「技能路由」健康面板

dsh-skill-router 0.5.0 在 DSH Web/Desktop 的 **设置 → 技能路由** 增加一个健康面板：只读展示版本、索引、漂移、隔离、来源、最近审计、反馈统计与运行态；列出隔离技能，并允许维护者在**填写理由 + 勾选确认**后释放隔离（复用插件同一套 `releaseSkill` → 审计 → `rebuildIndexInternal` 逻辑；重建会重新静态扫描，高危内容会被再次隔离）。

实现文件（均在 0.5.0 写作用域内）：

| 文件 | 作用 |
|---|---|
| `lib/ui-panel.js` | Host 路由定义 `GET /api/skill-router/health`（摘要由 `buildHealthSummary(deps)` 生成）、`POST /api/skill-router/release-quarantine`，纯函数校验/转义/摘要，`registerUiPanel(ctx, deps)` 挂载器 |
| `lib/client.js` | 可直接被 DSH 加载的 lazy-CJS Web 客户端 bundle（无需构建步骤），注册 `settings.section` slot |
| `test/ui-panel.test.mjs` | 临时 home + mock 请求的 32 项检查（含大量子断言） |
| `docs/UI.md` | 本文档 |

---

## 1. 真实 DSH API 证据（本机实测版本 0.3.0-rc.2）

本机安装为 `C:\Users\81521\AppData\Local\Programs\DeepSeek Harness\resources\app.asar`，其内 `dsh/package.json` 为 `@deepseek-ai/dsh-desktop-runtime@0.3.0-rc.2`。以下均为从该安装的 asar 源码/文档与 profile 中现役 UI 插件读到的真实约定，而非猜测：

### 1.1 客户端入口与构建方式

- `docs/subsystems/client-modules.md:101`（asar 内 `dsh/node_modules/@deepseek-ai/dsh/docs/subsystems/client-modules.md`）：
  「A package joins the table by declaring `dsh.client` (`platform: 'web'`, optional `inject` edges, optional `immediately`) in its package.json and exporting its built bundle at `exports["./client"]`」。
- `docs/subsystems/web-client.md:24`：模块系统是 lazy CommonJS table——加载 bundle 时只注册 factory，materialize 时以同步 `require` 传入平台模块。
- 现役先例：
  - `~/.dsh/profiles/desktop/node_modules/dsh-freellmapi/package.json`：`exports["./client"] = "./lib/client.js"`，`dsh.client = { platform: "web", inject: [ ... ] }`，`files` 含 `lib`。
  - `~/.dsh/profiles/desktop/node_modules/dshmarket/package.json`：`exports["./client"] = "./client/client.js"`，`dsh.client = { inject: [...], platform: "web" }`。
  - `~/.dsh/profiles/desktop/node_modules/dsh-freellmapi/lib/client.js:52-62, 534-539`：`window.__ModuleLoader__.load({ id, factory: (require) => { ... require('react') ... } })`；无构建步骤的纯 JS 先例。
  - `dsh-vizro/lib/client/index.js:17-19, 229-260`：另一份无构建 lazy-CJS 客户端，同样注册 `settings.section`。
- 结论：`lib/client.js` 写成 `window.__ModuleLoader__.load({ id: 'dsh-skill-router', factory })`，只 `require('react')`，**不需要打包/编译**；导出 `apply` / `inject`。

### 1.2 设置页注册（`settings.section` slot）

- `dsh-client-ui-settings/README.md:45`：「Settings pages, including a plugin's own settings page, register `settings.section` contributions」；`:47` 可选 `settings.section.icon`。
- `dsh-client-ui-settings-general/README.md:130`：导航是 `settings.section` ledger 的投影，label 可为 thunk。
- 现役先例：
  - `dshmarket/client/client.js:27439-27453`：
    `ctx.slots.register({ name: "settings.section", id: "market", order: 40, label: () => t("nav"), locale: NS, inject: () => ({ t }) }, Component)`。
  - `dsh-vizro/lib/client/index.js:246`：
    `ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: SLOT_ID, order: SLOT_ORDER, label: 'Vizro', locale: NS }, VizroPanel))`，由 `ctx.effect(...)` 包裹（`:243-249`）。
  - `dsh-mmx-bridge/lib/client.js:676-704`：`ctx.inject(['slots'], scope => ...)` + `ctx.slots.inject(slot, () => ctx.slots.register(...))`。
- 本插件实现：`lib/client.js` 的 `apply(ctx)` 在 `ctx.effect` 内执行
  `ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'skill-router', order: 80, label: L('技能路由','Skill Router') }, SkillRouterPanel))`。
  没有依赖 `ctx.locale`/`ctx.theme`，所以客户端 `exports.inject = ['slots']`；文案按 `navigator.language` 内置中/英两套。
- 未注册自定义图标（不提供 `settings.section.icon`），由设置壳显示默认齿轮，避免额外资产与 `files` 负担。

### 1.3 Host HTTP 路由与认证

- `docs/subsystems/web-server.md:16-27`：
  `interface WebRoute { kind: 'exact'|'prefix'; path: string; handler(req,res,peer?); auth?: WebAuthenticationRule }`，`:24` 注释「Defaults to required. Anonymous handlers may receive no Peer.」
- 同文档 `:53`：「After matching, `auth` resolves to `anonymous`, `required` (default), or `deny` ... Connection checks sources for both and calls ConnectionAuthentication only for authenticated routes.」；`:55`「Handlers receive the admitted Peer as their trailing parameter」。
- 同文档 `:57`：Token 插件用 `webserver/request` 做根 Token 交换；页面资源消费已认证 Peer。
- 真实源码 `dsh-host-webserver/src/index.ts:95-125`（`WebAuthPolicy` / `WebRoute`），`:643` `await responder.handler(req, res, admission.peer)`——认证后 handler 第三个参数确为 live Peer。
- `dsh-host-authentication-token/README.md:12, 48`：默认 launch token 换取 authority-bound Cookie，之后页面与 API 共用该浏览器认证；`/connect` 是唯一 `anonymous` 路由。插件自己的受保护路由只要声明 `auth: 'required'`（不写也是默认）即可复用这套 Cookie/Connection 认证，不存在插件自定义 bearer token 约定。
- 现役插件路由注册方式：
  - `dsh-vizro/lib/host/index.js:94-113`：`ctx.inject(['webServer'], sctx => sctx.effect(() => routes.map(r => sctx.webServer.register(r))))`。
  - `dsh-mmx-bridge/lib/index.js:1935-2194`：`ws.register({ kind: 'exact', path, handler })`（未显式 auth，依赖默认 required）。
  - `dshmarket/lib/routes.js:3396-3428` + `lib/index.js:159-265`：在自定义 handler 外套 `sameOrigin`/`connection.admit` 门禁；说明 Desktop 代理可能剥离 `origin/host/cookie/sec-fetch-site` 并注入 cookie，因此不能简单要求 Origin 必须存在。
- 本插件实现：
  - `registerUiPanel(ctx, deps)` 用 `ctx.inject(['webServer'], mount)` 等 `webServer` 出现（headless/CLI 没有 Web 服务时静默等待，不阻塞插件其它工具）；每条路由显式 `auth: 'required'`。
  - handler 第三参 `peer` 缺失直接 `401 unauthenticated`（单元测试可独立验证权限拒绝；DSH 0.3.0-rc.2 WebServer 按上条源码传入 Peer）。
  - 叠加同源兜底 `isSameOriginRequest`：拒绝 `sec-fetch-site: cross-site`、`Origin: null`/空串、跨域 Origin、非 loopback 且不在 `connection.trustedHosts`/bind host 内的 Host；允许缺失 Origin/Host（兼容 Desktop 代理；认证仍由 `auth:'required'` 承担）。`Origin` 为 loopback 且省略端口时容忍（对齐 dshmarket `http.js:151-258` 记录的新版浏览器行为）。
  - 不读取、不签发、不在 URL/响应里返回任何 token；客户端 `fetch` 仅 `credentials: 'same-origin'`。

### 1.4 现役 UI 的样式/错误姿势参考

- `dsh-freellmapi/lib/client.js:26-38`（注释）与 `dsh-vizro/lib/client/index.js:1-15`：组件抛错会让整个 slot 条目空白，所有注册步骤要有 guard；渲染只用 React 元素/文本子节点，无原始 HTML 注入。
- 主题 token 取自 DSH 现有样式（从 `dshmarket/client/client.js` / `dsh-mmx-bridge/lib/client.js` 实际出现的变量）：`--dsw-alias-bg-layer-2/3`、`--dsw-alias-settings-card-fill/stroke`、`--dsw-alias-border-l1/l2`、`--dsw-alias-brand-primary`、`--dsw-alias-button-primary-fill/hover`、`--dsw-alias-label-primary/secondary/tertiary/primary-foreground`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-state-success/warn/error-primary` 等；未自造 token，均带 fallback。

---

## 2. 接线清单（给 Lead 合并的最小 diff）

### 2.1 `package.json`

```jsonc
{
  "version": "0.5.0",
  "exports": {
    ".": "./index.js",
    "./client": "./lib/client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": [
    "index.js",
    "lib/*.js",            // 已覆盖 lib/client.js 与 lib/ui-panel.js
    "cordis.patch.yml",
    "locale/*.json",
    "icon.svg",
    "README.md",
    "LICENSE",
    "docs/UI.md"           // 可选：随包附带文档；不影响加载
  ],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": ["@deepseek-ai/dsh-client-ui-settings"]
    }
  }
}
```

- `dsh.client.platform: "web"` 与 `exports["./client"]` 是 DSH 扫描客户端入口的硬要求（见 §1.1）。
- `dsh.client.inject` 仅列 `@deepseek-ai/dsh-client-ui-settings`：确保设置页 slot 的 owner 先到（`dsh-freellmapi/lib/client.js:485-498` 明确记录过不排序导致卡片永不出现）。**不要**把 `@deepseek-ai/dsh-*` 写进 `dependencies`/`peerDependencies`（避免 profile 提升遮蔽运行时包）。
- `locale/*.json` 无需新增：客户端内置中/英文案，未向 `ctx.locale` 注册命名空间；`locale` 目录现有文件不变。
- `package.json` 的 `scripts.test` 加 `node test/ui-panel.test.mjs`（或 `node --test ...`，本文件用独立脚本方式运行，任何方式均可）。

### 2.2 `index.js`

在文件顶部增加：

```js
import { registerUiPanel } from './lib/ui-panel.js'
import { feedbackSummary } from './lib/feedback.js'
```

`apply(ctx, config)` 内、`return () => { ... }` 之前（放在 Watchdog 启动之后即可；也可放在 `skill_doctor` 注册之后）：

```js
// ── 设置页「技能路由」健康面板：只读摘要 + 隔离释放（/api/skill-router/*）──
// 复用与 skill_doctor / release_quarantine 相同的闭包回调，保证同口径、同锁、同缓存/审计。
const disposeUi = registerUiPanel(ctx, {
  home,
  version: VERSION,                              // VERSION 同步升为 '0.5.0'
  audit,                                         // (event) => void；index.js 的审计包装（尊重 auditEnabled）
  readIndex,                                     // () => loadIndex({indexJson,indexMd})
  diskSkills: () => scanSkills(userRoots()).filter(s => !s.invalid),
  userRoots,                                     // () => resolveUserRoots(...)
  projectRootsFor: (cwd) => projectRootsFor(cwd),
  readQuarantine: () => loadQuarantine(quarantinePath),
  releaseSkill: (name, info) => releaseSkill(name, info, quarantinePath),
  rebuildIndex: (opts) => rebuildIndexInternal(opts),  // 传入 {onlyArchived:true, reason:'release_quarantine_ui'}
  readAuditEvents: (opts = {}) => readAudit({ file: auditFile, limit: opts.limit ?? 20, includeRotated: opts.includeRotated === true }),
  feedbackSummary: () => feedbackSummary({ home }),    // 或直接写 ({home, file: path.join(routerDir,'feedback.json')})
  getLastSweep: () => lastSweep,
  getWatchdog: () => watchdog?.snapshot?.() ?? null,
  getStats: () => stats.snapshot(),
  guardEnabled,
  sources: (cwd) => listSources({ home, cwd }),
})
disposers.push(() => { try { disposeUi?.() } catch { /* teardown 不抛 */ } })
```

说明：

- `inject` 保持 `['tools']` 不变：`registerUiPanel` 自己用 `ctx.inject(['webServer'], ...)` 等待 Web 服务，因此 headless/CLI 不因缺少 `webServer` 而不激活，面板在没有 Web 时不注册。
- `deps` 全部可省略并回退到 `ui-panel.js` 的默认实现（直接读 `~/.dsh/...`）；但生产接线建议全部注入上面这些**同一组闭包**，原因：`releaseSkill`/`rebuildIndexInternal` 共享 index.js 的 `scanCache`、`withFileLock`、`lastSweep`、`stats`、`audit`，且 `feedbackSummary` 读的是当前插件 home。尤其 `rebuildIndex` 若不注入，面板释放按钮会禁用并在 POST 返回 `503 release_unavailable`（不会误释放）。
- `readOnly` 接口不会调用 `audit`/`releaseSkill`/`rebuildIndex`，也不会写任何文件（测试已验证文件哈希前后一致）。
- `index.js` 已有 `scanSkills`、`loadQuarantine`、`releaseSkill`、`readAudit`、`listSources` 的 import，不需要新增（除 `registerUiPanel` 与 `feedbackSummary`）。
- 可选：`getTrustedHosts` 不用写，`registerUiPanel` 会从 `ctx.get('connection')?.trustedHosts` 与 `ctx.get('webServer')?.host` 读取。

### 2.3 部署到桌面 profile

`~/.dsh/profiles/desktop/node_modules/dsh-skill-router` 当前是到仓库的硬链接副本（0.4.0 安装产物）；新增 `lib/client.js`、`lib/ui-panel.js`、`docs/UI.md` 后需由 Lead 按既有安装/重载流程同步（`install_bundle` 或重建硬链接）并重启/重载宿主。客户端模块由 `clientModules` 按 `package.json` 的 mtime/内容变化重扫；已打开的页面需刷新（Ctrl+F5）才会加载新 bundle。宿主需重启使 `index.js` 新接线生效。

---

## 3. Host API 契约

### 3.1 `GET /api/skill-router/health`

只读。成功 `200 application/json; charset=utf-8`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。响应体顶层：

```jsonc
{
  "ok": true,
  "plugin": "dsh-skill-router",
  "version": "0.5.0",
  "generatedAt": "ISO",
  "home": "…",
  "capabilities": { "release": true, "readOnly": true },
  "index": { "count": 517, "flagged": 0, "source": "…/skills-INDEX.json", "updatedAt": "ISO|null", "unhashed": 0 },
  "disk": { "total": 530, "archived": 517, "userRoots": 2, "projectRoots": 0 },
  "drift": {
    "total": 0, "clean": true,
    "missing": [], "stale": [], "unindexedArchived": [],
    "missingCount": 0, "staleCount": 0, "unindexedArchivedCount": 0, "unhashed": 0
  },
  "quarantine": {
    "count": 0, "flagged": 0, "mismatch": false,
    "items": [{ "name": "…", "reason": "…", "verdict": "block", "riskScore": 85, "sha256": "…|null",
                "path": "…", "quarantinedAt": "ISO", "updatedAt": "ISO",
                "findings": [{ "id": "…", "severity": "…", "category": "…", "message": "…", "file": "…", "line": 3, "count": 1 }] }]
  },
  "guard": { "enabled": true, "lastSweep": { "at": "ISO", "reason": "manual", "scanned": 1, "allow": 1, "warn": 0, "blocked": 0, "findingsByRule": {} } },
  "sources": {
    "available": true, "configPath": "…", "configExists": false, "configOk": true, "configError": "",
    "roots": [{ "scope": "project|user", "id": "user-dsh", "dir": "…", "exists": true, "disabled": false, "skillCount": 5 }],
    "upstreams": [{ "id": "…", "repo": "owner/repo", "ref": "v1", "commit": "…", "subdir": null, "version": null, "nameCount": 5, "disabled": false }],
    "disabledSources": [], "disabledRoots": [], "attributionCount": 5
  },
  "audit": { "file": "…/audit.jsonl", "recent": [{ "ts": "ISO", "event": "route|rebuild|guard_block|quarantine_release|…", "name": "…", "reason": "…", "via": "ui", "indexed": 42, "blocked": 1 }] },
  "feedback": {
    "available": true, "updatedAt": "ISO|null", "total": 3, "helpful": 2, "notHelpful": 1, "helpfulRate": 0.667, "boostedSkills": 1,
    "skills": [{ "skill": "…", "total": 2, "helpful": 2, "notHelpful": 0, "helpfulRate": 1, "boost": 0.08, "lastAt": "ISO" }],
    "recent": [{ "skill": "…", "helpful": true, "reason": "…", "ts": "ISO" }]
  },
  "runtime": { "stats": { "total": 4, "errors": 0, "byKind": {}, "durations": {}, "last": {} }, "watchdog": { "running": true, "driftCount": 0, "rebuildCount": 0, "rebuildFailures": 0, "degraded": false } },
  "warnings": []
}
```

- 口径与 `skill_doctor` 一致（`index.js:546-587`）：漂移只统计「索引中但磁盘缺失 / sha256 过期 / 磁盘已归档但索引漏收」，隔离区名字与 `quarantined:true` 条目不参与漂移；`unhashed` 单独提示。
- 所有子段独立 try/catch：某数据源抛错不会让整页 500，而是该项降级为空并写入 `warnings`。
- 输出前做白名单字段清洗与截断（name≤128、reason≤500、message≤300、findings≤12、audit 仅白名单键）；不返回原始隔离元数据里的未知字段、不返回 hash 之外的内部对象。
- 写响应时额外把 JSON 文本中的 `<` `>` `&` 转成 `\u003c/\u003e/\u0026`（`JSON.parse` 后仍是原字符），防止响应被误嵌入 HTML 时形成 `</script>` 或标签；客户端 React 文本子节点再转义一次。

错误统一 `{ ok:false, code, error }`：`401 unauthenticated`、`403 untrusted_origin`、`405 method_not_allowed`、`500 health_failed`。

### 3.2 `POST /api/skill-router/release-quarantine`

请求头：`Content-Type: application/json`（否则 `415 unsupported_media_type`）；请求体上限 8192 字节（超限 `413 body_too_large`）；仅接受 JSON 对象且键**严格**为 `name`/`reason`/`confirm`：

```json
{ "name": "evil-skill", "reason": "已审查并修复外部下载脚本", "confirm": true }
```

校验（任一失败 `400 {ok:false, code, error}`，不调用任何业务回调）：

| code | 条件 |
|---|---|
| `invalid_body` | 非对象/数组/空 body |
| `invalid_json` | 非法 JSON |
| `unexpected_field` | 出现白名单之外的字段（如 `admin`、`force`） |
| `confirmation_required` | `confirm !== true`（字符串 `"true"`、`1` 都拒绝） |
| `invalid_name` | 非字符串或不符合 `^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$`（拒绝 `../`、斜杠、空白、尖括号、控制字符等） |
| `invalid_reason` / `reason_required` / `reason_too_long` | 非字符串 / trim 后为空 / >500 字符 / 控制字符 |

业务校验与执行顺序：

1. 读取当前隔离区（与后续同一份 store），`name.toLowerCase()` 不存在 → `404 not_quarantined`，不写审计。
2. 未注入 `rebuildIndex` → `503 release_unavailable`，不释放。
3. **串行化**执行：`releaseSkill(name, { reason, via: 'ui', source: 'ui' })` →失败 `409/500`，无审计无重建。
4. 写审计 `{ event: 'quarantine_release', name, reason, via: 'ui', source: 'ui' }`（优先 `deps.audit`，即 index.js 的审计包装；否则直接 `appendAudit` 到 `<home>/.dsh/skill-router/audit.jsonl`）。审计写入抛错 → `500 audit_failed`，`released:true`，**不继续重建**。
5. `rebuildIndex({ onlyArchived: true, reason: 'release_quarantine_ui' })`（index.js 传入的 `rebuildIndexInternal`，内含 `withFileLock`、`runGuardSweep`、静态扫描、`quarantineSkill` 再隔离、`buildIndex`、审计 `rebuild`）。抛错 → `500 rebuild_failed`、`released:true`，另写审计 `quarantine_release_rebuild_failed`。
6. 重新读取隔离区判断 `requarantined`；成功 `200`：

```jsonc
{
  "ok": true, "name": "evil-skill", "released": true, "requarantined": false,
  "rebuilt": { "indexed": 517, "quarantined": 0, "total": 530, "scanned": 530 },
  "audit": { "event": "quarantine_release", "via": "ui" },
  "message": "已释放「evil-skill」并重建索引；当前隔离 0 项。"
}
```

若内容仍被静态扫描判为 `block`，`requarantined: true` 且 `message` 明确提示「已重新隔离」。写接口**只有这一条**，不提供关闭守卫、修改策略、任意重建等能力。

---

## 4. 客户端行为与安全

- 加载态：首屏 `aria-busy` 的占位卡片 +「正在读取健康状态…」。
- 错误态：无数据时整页错误卡（区分 401/403 会话/权限、503 宿主未提供路由、网络错误），带「重试」；已有数据时刷新失败保留旧数据并在顶部显示「刷新失败（显示的是上次成功的数据）」，不空白。
- 空状态：无隔离技能、索引为空/未建立、无审计、无反馈均有明确说明；`drift.clean` 显示「无漂移」。
- 释放流程：每个隔离项显示名称、风险分、verdict、隔离原因、时间/路径、扫描发现前 6 条；点「释放隔离…」展开表单，必须填理由（≤500 字）+ 勾选确认，两个都有才启用「确认释放并重建」。提交中按钮显示「正在释放并重建索引…」并禁用；成功/重新隔离/失败均在该区域用 `role=status|alert` 展示；成功后自动刷新健康摘要。
- 若 `health.capabilities.release === false`，释放按钮禁用并提示宿主未接回调。
- XSS：客户端只用 `React.createElement` + 文本子节点渲染动态值（名称、理由、finding message、路径、审计 reason、反馈 reason 等），源码中无 `dangerouslySetInnerHTML` / `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `document.write` / `eval` / `new Function` / `srcdoc` / `javascript:`；测试对源码做静态 sink 扫描。Host 对 JSON 响应做 `<>&` Unicode 转义并设置 `nosniff`；两层防护都有测试。
- Token：客户端不接触 token，`fetch` 用 `credentials:'same-origin'`；不把任何凭据写入 DOM/日志/状态。
- 无障碍：语义化 `section`/`h2`/`h3`、按钮 `type="button"`、`aria-expanded`/`aria-controls`、`label htmlFor`、状态 `role="status"`/`role="alert"`；未移除默认焦点轮廓。
- 响应式：统计网格 `repeat(auto-fit, minmax(148px,1fr))`，长路径/哈希/技能名 `overflowWrap:anywhere`、`wordBreak:break-word`；根容器 `maxWidth:980px`、`boxSizing:border-box`。

---

## 5. 测试

```powershell
cd D:\MyProject\研究学习\DSH插件\dsh-skill-router
node --check lib/ui-panel.js
node --check lib/client.js
node test/ui-panel.test.mjs
```

当前结果（2026-12-14）：`node --check` 通过；`node test/ui-panel.test.mjs` **32/32 PASS**。测试完全隔离：`fs.mkdtempSync(os.tmpdir()/dsr-ui-test-*)` 作为 home，结束删除；不读写真实 `~/.dsh`。

覆盖点：

- 纯函数：`validateReleaseRequest`（确认/多余字段/名字/理由/控制字符/Unicode 名字/长度边界）、`isSameOriginRequest`（同源/Desktop 缺 Origin/loopback 省略端口/跨端口/跨域/跨站/非受信 Host/受信 authority）、`writeJson` 转义与安全头、`sanitizeQuarantineItems`/`sanitizeAuditEvents` 白名单截断。
- doctor 摘要：模拟 deps 的索引/磁盘/漂移/隔离/来源/审计/反馈/运行态全字段断言；隔离标记不一致；空数据；数据源抛错降级 warnings；**真实临时 home 默认 deps**（真实 index JSON、quarantine.json、audit.jsonl、feedback.json、sources 根）并校验 GET 前后文件哈希完全一致（只读）。
- 路由注册：headless 等待 `webServer` 不抛；`auth:'required'` + `kind:'exact'` + 路径正确；webServer.register 冲突只告警；dispose 释放。
- 权限/来源：无 Peer 401、跨域/跨站/非法 Host 403、非 GET 405；写路由 GET 405、非 JSON 415、坏 JSON 400、超 8192 413，且均无任何 release/audit/rebuild 调用。
- 参数校验逐项 400 与无副作用；不在隔离区 404；无 rebuildIndex 503。
- 释放调用：成功路径严格 `release → audit → rebuild` 顺序与参数；重建后重新隔离；rebuild 抛错/审计抛错/releaseSkill 抛错/返回失败；真实临时 quarantine 配合 `guard.releaseSkill` + `audit.appendAudit` 端到端验证文件状态与审计行。
- 客户端：`window.__ModuleLoader__.load` 捕获 + factory 仅 require react；`apply` 在 `ctx.effect` 中 `slots.inject('settings.section')` 并 register `{name:'settings.section', id:'skill-router'}`；缺 slots 不抛；fake React 初始渲染为加载态不抛；无危险 DOM sink；`requestHealth/requestRelease` 的同源凭据、JSON、错误码/权限错误映射。

额外真实 React 渲染自证（不新增仓库依赖）：在系统临时目录安装 `react@18.3.1` + `react-dom@18.3.1`，用真实 `React.createElement` 替换 hook 调度，分别以「加载态 / 已加载并展开释放表单（含 `<img onerror>`、`<script>` 注入串）/ 401 整页错误 / 全空状态」四组状态调用 `ReactDOMServer.renderToStaticMarkup(<SkillRouterPanel/>)`：

- 已加载页输出 25,970 字节 HTML，含 `&lt;img src=x onerror=alert(1)&gt;`、`&lt;script&gt;alert(1)&lt;/script&gt;`、`warn &lt;b&gt;` 等转义文本，**不包含**任何来自数据的裸 `<img ...>` 或 `<script>alert(1)</script>` 标签；
- 空状态输出含「当前没有隔离技能 / 无漂移 / 暂无审计记录 / 暂无反馈数据 / 索引为空」，无 `undefined` 文本；
- 错误态输出 `role="alert"` 且 `<b>` 被转义。四组全部通过（`ALL REAL REACT SSR CHECKS PASSED`）。

真实浏览器端到端自证（同样不新增仓库依赖；临时目录安装 `react@18.3.1`、`react-dom@18.3.1`、`playwright-core@1.55.0`，用本机 Chrome headless）：

- 测试页面通过真实的 `window.__ModuleLoader__.load` → `factory(require('react'))` → `ReactDOM.createRoot` 挂载仓库里的 `lib/client.js` 的 `SkillRouterPanel`；页面的同源 `fetch` 打到本地 Node HTTP server 上**实际的** `lib/ui-panel.js` `createUiRoutes` handler（第三个参数传模拟已认证 Peer），即「真实 Chrome + 真实 React + 真实客户端 bundle + 真实 Host handler」。
- 流程与结果：`GET /api/skill-router/health` → `200`；打开 `evil-skill` 释放表单（未填理由时确认按钮 disabled；只填理由仍 disabled；填理由 + 勾选后 enabled）→ `POST /api/skill-router/release-quarantine` → `200` → 自动刷新健康摘要 `200`；服务端顺序 `release → audit → rebuild`，审计文件写入 `quarantine_release` 行；页面显示成功提示、`evil-skill` 卡片消失、仅剩 1 个释放按钮。
- 再释放 `still-bad`（fixture 模拟 rebuild 扫描后再次 block）→ `200` → 页面显示「仍被静态扫描判定为高风险，已重新隔离」，卡片与释放按钮保留，store 中仍为隔离。
- XSS：隔离原因含 `<img src=x onerror="window.__xss=1">`、finding 含 `<script>window.__xss=2</script>`，渲染后 `window.__xss === undefined`，`#root` 内无 `img`/`script` 节点，`innerHTML` 中只出现 `&lt;img src=x onerror=...` / `&lt;script&gt;window.__xss=2&lt;/script&gt;` 转义文本；释放理由中的 `<b>` 只作为文本显示。
- 主题/响应式/错误：深色主题计算色 `color=rgb(230,237,243)` / `background=rgb(22,24,29)` 可读；460px 窄视口 `document.documentElement.scrollWidth = 460 = innerWidth` 无横向溢出；401 拦截响应显示整页错误卡（`role=alert`）与「重试」按钮；整轮 `consoleErrors=[]`、`consoleWarnings=[]`、`pageErrors=[]`。
- 截图与请求摘要保存在系统临时目录 `C:\Users\81521\AppData\Local\Temp\dsr-react-ssr\shots\`：`01-light-loaded.png`、`02-light-release-form.png`、`03-light-release-success.png`、`04-light-requarantined.png`、`05-dark-loaded.png`、`06-narrow-loaded.png`、`07-error-401.png`、`summary.json`（该目录为一次性验证产物，不随仓库提交）。
- 本轮真实浏览器 E2E 实测发现并修复了 3 个只在已加载数据分支出现的显示缺陷：隔离时间显示 `[object Object]`（React 元素与字符串拼接括号错位）、最近审计字段无间隔（相邻文本节点被当作一个 flex 匿名项，改为独立 span + gap）、统计网格 148px 下 6 张卡片发生 5+1 换行（minmax 改 136px）。

---

## 6. 实机验证记录与残余风险

- **真实 DSH 桌面 GUI 已验收（由 root/Lead 在真实窗口操作，ui-engineer 只读截图核对）**：profile 0.5.0 由 Lead 同步并 disable→enable 重载成功（applied，无 warnings）。在真实 DSH 桌面窗口打开 **Settings → 技能路由** 后，面板实际渲染并显示真实 host 数据：
  - `docs/screenshots/router-settings-0.5.0-top.jpg`（真实 DSH 窗口顶部）：设置弹窗左侧导航出现「技能路由」并选中；标题「技能路由」+ 绿色「正常」徽标 + `v0.5.0`；统计卡：索引条目 **517**（隔离标记 0 条）、索引漂移 **0**（无漂移）、隔离技能 **0**（静态扫描判定 block）、技能来源 **2**（上游 2 个 · 归因 100 个名称）、最近审计 **8**（显示最近 8 条事件）、反馈统计 **—**（暂无反馈数据）；「隔离技能」空状态「当前没有隔离技能；安全守卫发现的高风险技能会出现在这里。」；「索引与漂移」显示索引与磁盘一致、索引文件 `C:\Users\81521\.dsh\skills-INDEX.json`、更新时间 2026-12-14 23:13:36、磁盘技能 630（归档 517）；「技能来源」真实配置路径与技能根（user-dsh 403、user-agents 227）。
  - `docs/screenshots/router-settings-0.5.0-audit.jpg`（真实 DSH 窗口中段）：技能来源真实数据（`user-dsh` 403 个技能目录、`user-agents` 227 个技能目录、上游 `pstack` cursor/plugins#pstack @0a7e681e52 v0.15.51 60 个技能、`mattpocock` mattpocock/skills @dc4eb4d7e5 v1.3.2 40 个技能）；最近审计真实事件（`route` 213ms/140ms/117ms/23ms/280ms、`runtime_guard_installed` 等），带真实时间戳与 ms；审计文件 `C:\Users\81521\.dsh\skill-router\audit.jsonl`。
  - ui-engineer 用 wincu **只读**窗口截图独立捕获的中段画面：`C:\Users\81521\AppData\Local\Temp\windows-computer-use-4862a21d314a40f5a3e113ae302b56f6.png`（与上条真实窗口一致，佐证来源/审计渲染；未被修改内容）。
  - 这说明：真实 DSH web client 的模块系统加载了本包 `exports["./client"]`、`settings.section` 注册生效、浏览器携带 DSH Cookie 同源请求 `GET /api/skill-router/health` 得到真实数据并渲染；真实隔离为 0，因此释放按钮在真实窗口中未点验（释放流程由真实 Chrome+真实 React+真实 host handler E2E 与单元测试覆盖）。
  - 边界说明（操作权限，不是产品缺陷）：ui-engineer 作为委派子代理被宿主策略禁止向 DSH 可执行窗口注入输入（wincu `foreground keypress` → `HOST_INPUT_DENIED`；wincu 浏览器 lane 打开 `http://127.0.0.1:40173` → `WCU_POLICY_DENIED`；`cua.getApp` → `APP_APPROVAL_UNAVAILABLE`），因此真实窗口的点选/滚动由 root CUA 完成，ui-engineer 负责只读截图核对与文案/代码验证。live host 未认证请求 `GET /api/skill-router/health` 返回 **401**（DSH 认证栅栏生效）。
- 已知能力边界：
  1. 依赖 DSH `webServer` 服务与 `settings.section` slot（当前 desktop 0.3.0-rc.2 已实证存在）；若未来宿主移除此 slot 名，面板会静默不出现，不影响工具与路由。`dsh.client.inject` 需包含 `@deepseek-ai/dsh-client-ui-settings`。
  2. `peer` 必需：依赖 WebServer 为 `auth:'required'` 路由传入 live Peer（当前源码 `dsh-host-webserver/src/index.ts:643` 已证实）；若更老宿主不传 Peer，路由会 401，需升宿主或调整（以当前版本为准）。
  3. Desktop 代理可能剥离 Origin/Host；同源兜底允许缺失，最终认证依赖 DSH `auth:'required'` + Connection 的请求门禁。若宿主被配置为对局域网/公网开放，任何已登录该 DSH 的浏览器都能使用同源写接口释放隔离——这是维护者权限接口，操作必须确认且写审计；没有额外的 role 级授权（DSH 当前只有 Peer 级认证，没有插件可查询的角色 ACL 证据）。
  4. 释放会同步执行 `releaseSkill` + `rebuildIndexInternal`（全量扫描/重建），大索引时请求可能耗时数秒；客户端在提交期间禁用按钮并显示进行中，无进度百分比。
  5. 面板按点击「刷新」/释放成功后刷新，不做后台轮询，因此索引/Watchdog 变化不会自动推送到已打开的设置页。
  6. 可视化：真实 DSH 窗口已实拍浅色顶部概览与中段来源/审计（见 §6）；深色主题与 460px 窄屏已在本机真实 Chrome + React harness 中检查（无横向溢出、转义/对比度正常）。尚未在真实 DSH 窗口里实拍深色主题与窄屏，也未在真实窗口点击释放（真实隔离为 0，释放由 E2E 模拟隔离 + 单测覆盖）；如后续使用中主题 token 取值与 harness 近似值有差异，以真实 DSH token 为准（CSS 只用 `--dsw-alias-*` 变量）。
