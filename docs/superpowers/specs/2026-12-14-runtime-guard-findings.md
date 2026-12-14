# 运行时工具护栏（优先 1）宿主契约与实现发现

- 日期：2026-12-14
- 范围：DSH 运行时工具执行前拦截点、payload、决策与审批语义的源码取证；`lib/runtime-guard.js` 的实现边界与 Lead 接线说明。
- 取证对象：本机安装版 `C:\Users\81521\AppData\Local\Programs\DeepSeek Harness\resources\app.asar` 内 `/dsh/`（`@deepseek-ai/dsh-desktop-runtime@0.3.0-rc.2`）。下文 `app.asar:/dsh/...` 均指该安装包内的只读路径。
- 交叉核对：本机源码检出 `D:\MyProject\研究学习\DeepseekHarness`（`@deepseek-ai/dsh-root@0.3.0-rc.2`）的 `packages/core/tools/src/{events,contracts,pipeline}.ts` 与安装包内同名源码逐字节一致（比较结果均为 True）。取证以安装包内源码为准。

## 1. 结论

1. **DSH 确实存在通用工具执行前钩子：`tools/pre-execute`**，是 cordis waterfall 事件，签名为 `(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>`。因此不需要退而求其次做工具包装或只靠 approval 配置；本模块直接安装到真实钩子上。
2. **payload 是 `exec`，不是 `(toolName, args)`**：工具名在 `exec.name`，解析后的参数在 `exec.arguments`（复数），调用方会话在 `exec.agent.session.id`，调用 id 在 `exec.callId`。
3. **返回决策有四种**：`{kind:'allow'}`、`{kind:'deny', reason, info?}`、`{kind:'cancel'}`、`{kind:'ask', reason?, displayReason?}`。`ask` 由宿主审批服务解析：只有 `allowed-once` 放行；`rejected` / `cancelled` / `unavailable` 都转成 `deny`。**没有 approval 服务、没有 agent、或没有可用审批通道时，`ask` 自动按 `APPROVAL_UNAVAILABLE` 拒绝**，不会悄悄放行。
4. 本模块默认 `action:'ask'`：有审批通道时让用户逐次确认（一次授权仅一次）；无通道时由宿主安全降级为拒绝。也可配置 `action:'deny'` 直接拒绝，不进入审批。

## 2. 真实宿主源码证据

> 路径均在 `app.asar:/dsh/` 下；可用 `.tmp`/`_lead` 的只读 asar 读取脚本查看。

### 2.1 钩子声明与 payload

| 证据 | 内容 |
|---|---|
| `node_modules/@deepseek-ai/dsh-tools/src/events.ts:8-18` | 声明 `'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>`；注释：允许/拒绝/取消/要求确认，`next()` 委托为 allow，缺失审批支持时 `ask` 转为拒绝；`@mode waterfall` |
| `node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:249-312` | `ToolExecutionInput` / `ToolExecution`：`name`、`arguments`（解析后的参数，经无损 JSON 物化并 deep-frozen）、`agent?`、`callId`、`rootCallId`、`signal`、`definition?`、`host?`、`parent?` |
| `node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:472-485` | `PreToolDecision` 四种形状（见上）；`ask` 的 `displayReason` 为 `{ en: string; [locale: string]: string }` |
| `node_modules/@deepseek-ai/dsh-tools/src/pipeline.ts:314-316`（打包产物 `lib/shared-DQyaYz78.js:1461`） | `const gate = await this.ctx.waterfall(carrier, 'tools/pre-execute', exec, () => Promise.resolve({ kind: 'allow' }))` |
| `node_modules/@deepseek-ai/dsh-tools/src/pipeline.ts:318-340`（`lib/shared-DQyaYz78.js:1462-1495`） | `gate.kind === 'ask'` 时调用 `serviceAsk(exec, gate)`；随后 `allow/deny/cancel` 处理，deny 物化为 `Error: <reason>` 的失败结果，工具体不执行 |
| `node_modules/@deepseek-ai/dsh-tool-jobs/src/index.ts:287` | 真实插件用法：`ctx.on('tools/pre-execute', (exec, next) => { ... return next() }, { prepend: true })` |
| `node_modules/@deepseek-ai/dsh-experimental-auto-review/src/index.ts:716-722,745-772` | 官方 auto-review 返回 `{ kind: 'ask', reason, displayReason }`，并先 `await next()` 尊重下游决策；`message`/`displayReason` 被真实审批 UI 使用 |
| `node_modules/@deepseek-ai/dsh-workspace-changes/src/index.ts:183-191` | 真实插件通过 `const session = exec.agent?.session` 取会话，并总是 `return next()` 放行 |
| `node_modules/@deepseek-ai/dsh-session/src/session.ts:45-47` | Session 的 `readonly id: SessionId`（来自 header），即 `exec.agent?.session.id` |

### 2.2 `ask` 的审批语义

`node_modules/@deepseek-ai/dsh-tools/src/pipeline.ts:558-605`（安装包打包产物 `lib/shared-DQyaYz78.js:1692-1740`）：

- 审批服务可用性：`ctx.get('approval')`；缺失则 `ask.reason` 作为理由，返回 `APPROVAL_UNAVAILABLE` 的拒绝。
- `exec.agent === undefined`：没有会话可审计/无可路由 UI，同样 `APPROVAL_UNAVAILABLE`。
- 否则 `approval.request({ agent, toolName, callId, reason?, displayReason?, signal })`：
  - `allowed-once` → `{ kind: 'allow' }`（仅本次放行）；
  - `rejected` → deny + `APPROVAL_REJECTED`；
  - `cancelled` → deny + `APPROVAL_CANCELLED`；
  - `unavailable` → deny + `APPROVAL_UNAVAILABLE`。
- 结论：默认 `action:'ask'` 不会在无审批环境放行；只有宿主明确返回 `allowed-once` 才执行。

### 2.3 cordis 事件 API 与清理

| 证据 | 内容 |
|---|---|
| `node_modules/@deepseek-ai/cordis/src/events.ts:299-316` | `waterfall`：监听器最外层优先；最后一个参数是 `next`；`next` 只能调用一次；不调用 `next` 即否决后续链路；监听器先被移除则自动跳过 |
| `node_modules/@deepseek-ai/cordis/src/events.ts:351-364` | `ctx.on(name, listener, options?)` 返回 disposer（`() => boolean`：仍注册返回 true，已移除返回 false）；`{ prepend: true }` 插到最前 |
| `node_modules/@deepseek-ai/dsh-session/src/index.ts:61` | `'session/disposed'(session: Session)` 事件；真实插件 `dsh-workspace-changes/src/index.ts:158` 用它做会话级清理 |
| `node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts:490`、`dsh-tool-pwsh/src/index.ts:430` | 真实 shell 工具名为 `bash`、`pwsh` |
| `node_modules/@deepseek-ai/dsh-tool-fs/src/index.ts:1-15` 及 `read.ts/write.ts/edit.ts/apply-patch.ts` | 真实文件工具名为 `read`、`write`、`edit`、`apply_patch`（不是 `read_file`/`write_file`）；路径参数为 `path` |
| `node_modules/@deepseek-ai/dsh-tool-terminal/src/index.ts:210` | 终端工具 `terminal_send`，文本参数 `text` |

### 2.4 本模块如何对接真实契约

- `guard.install(ctx, { prepend: true })` 调用 `ctx.on('tools/pre-execute', listener, { prepend: true })`，并调用 `ctx.on('session/disposed', ...)` 在会话销毁时自动 `resetSession`。
- 监听器签名 `async (exec, next)`，读取 `exec.name`、`exec.arguments`、`exec.agent?.session?.id`、`exec.callId`；只调用 `scanToolCall(exec.name, exec.arguments)`，不修改冻结的 `exec` 或参数。
- 安全/未触发时 `return next()`；触发时先 `await next()`：下游若返回 `deny`/`cancel`/`ask`，原样返回下游决策（更强决策优先），只有下游为 `allow` 时才返回本护栏的 `ask`/`deny`。这与官方 auto-review 的 waterfall 组合方式一致。
- disposer 移除 `tools/pre-execute` 与 `session/disposed` 监听，默认清空内存会话状态、最近决策，并幂等；卸载后即使旧 listener 引用被调用也直接 `next()`。
- 本模块不读取或写入磁盘（`home` 仅记录在 `snapshot()` 中），避免跨进程残留信任状态；`resetSession`、`noteSkillUnloaded`、`clearSessions`、`session/disposed`、`dispose` 均可清理会话。

## 3. 实现摘要与导出 API

文件：`lib/runtime-guard.js`（无第三方依赖，纯 Node ESM）。

### 3.1 纯策略导出（可独立单测）

- `DEFAULT_POLICY`：默认策略常量。
- `RISK_CATEGORIES`：`credentials` / `exfiltration` / `destructive` / `download-execute`。
- `resolvePolicy(input)`：归一化策略（不修改入参）。
- `normalizeSkillRecord(skillInfo, policy)`：归一化 `{name, trustLevel, trusted, sha256}`。
- `isTrustedSkill(skillInfo, policy)`：仅 `trustedTrustLevels`（默认 `trusted`、`known-source`）可信；`local`、`unknown`、缺失或未知值都按未信任。
- `riskCategoryOf(finding)`：把 `scanToolCall` finding 映射到风险类别（`sensitive_path_reference` 低危提及不归类；`.env` 读写、SSH/AWS/系统凭据读取等 `tool_sensitive_path_access`/`credential_read_command` 归 `credentials`）。
- `assessToolCall(toolName, args, {policy?, loadedSkills?})`：**纯函数策略入口**；不读写会话、不审计、不改入参；返回 `{action, kind, decision, reason, riskCategories, findingIds, findings, scanVerdict, riskScore, guarded, active, loadedSkills, untrustedSkills}`，其中 `decision` 可直接作为宿主 `PreToolDecision`。
- `sessionIdOf(source)`：从 `exec.agent.session.id` / `{sessionId}` / 字符串提取会话 id。

### 3.2 护栏实例

`createRuntimeGuard({home?, policy?, audit?, logger?, maxRecent?})` 返回：

- `noteSkillLoaded(sessionId, {name, trustLevel, sha256?})`：记录/更新该会话加载的技能；同名重载更新信任级别；缺 sessionId 或缺技能名返回 false。
- `noteSkillUnloaded(sessionId, skillName?)`：卸载一个技能；省略技能名则清空该会话。
- `resetSession(sessionId)` / `clearSessions()`：清理单个/全部会话。
- `assess(toolName, args, ctx)`：只读评估（`ctx` 可为 `ToolExecution`、`{sessionId}` 或字符串）。
- `install(ctx, {prepend?=true, observeSessionDisposal?=true, clearSessionsOnDispose?=true})`：安装真实钩子，返回幂等 disposer；重复 install 在 dispose 前会抛错。
- `snapshot()`：返回策略、hook 状态、各会话技能（含是否未信任）、统计与最近决策（不含原始命令/参数）。
- `setPolicy(next)` / `getPolicy()`、`isInstalled()`。

默认策略（`DEFAULT_POLICY`）：`enabled:true`、`action:'ask'`、`onlyAfterUntrustedSkill:true`、`trustedTrustLevels:['trusted','known-source']`、`riskCategories:['credentials','exfiltration','destructive','download-execute']`、`failClosed:false`、`reasonPrefix:'Runtime guard'`。策略字段可部分覆盖；`riskCategories:[]` 或 `enabled:false` 可停用对应检查；`action:'deny'` 直接拒绝；`onlyAfterUntrustedSkill:false` 可对所有会话生效（包含没有技能记录的调用）。

审计回调（`audit(event)`）收到的事件类型：`skill_loaded`、`skill_unloaded`、`session_reset`、`sessions_cleared`、`installed`、`decision`、`error`、`disposed`。`decision` 字段包含 `sessionId/toolName/callId/action/policyAction/superseded/reason/riskCategories/findingIds/scanVerdict/riskScore/untrustedSkills`，**不包含原始命令、URL、参数或 evidence**；审计回调抛错或返回 rejected Promise 只记 `logger.warn`，不影响拦截决策。评估抛错时默认 `next()` 放行并写 `runtime_guard_error`；策略 `failClosed:true` 时直接返回 deny。

## 4. Lead 对 `index.js` 的最小接线

仅需以下改动（均在 `dsh-skill-router/index.js`）：

1. 顶部增加导入：

```js
import { createRuntimeGuard } from './lib/runtime-guard.js'
```

2. 在 `apply(ctx, config)` 中、`audit` 函数定义之后（当前约 119 行之后）创建并安装；把 `audit` 事件转给现有审计器，`ctx.logger` 转给日志器：

```js
const runtimeGuard = (config?.runtimeGuard === false || !guardEnabled)
  ? null
  : createRuntimeGuard({
      home,
      policy: config?.runtimeGuardPolicy,
      audit: (event) => audit(event),
      logger: ctx.logger,
    })
if (runtimeGuard && typeof ctx.on === 'function') disposers.push(runtimeGuard.install(ctx))
```

（`runtimeGuardPolicy` 可支持例如 `{action:'deny'}` 或 `{riskCategories:['credentials','exfiltration','destructive']}`；`runtimeGuard:false` 可关闭。若希望静态 `guard:false` 时仍启用运行时护栏，可把 `|| !guardEnabled` 去掉，但此时 `load_skill` 的 trust 计算块也不会执行，需要另行计算 trust。）

3. 在 `load_skill` 的 `execute(args, exec)` **成功加载且完整性校验通过之后**（当前约 367-381 行，`const level = trustLevel(...)` 之后、`return { ... }` 之前）记录本次加载：

```js
if (runtimeGuard) {
  runtimeGuard.noteSkillLoaded(exec?.agent?.session?.id, {
    name,
    trustLevel: level,
    sha256: integrity.actual ?? null,
  })
}
```

这里 `name` 是 `load_skill` 内的技能名，`level` 是已有的 `trustLevel(entry ?? { name, path: res.path })`，`integrity.actual` 是已校验的 SHA-256（未索引活跃技能为 `null`，`trustLevel` 为 `local` → 未信任）。被隔离/校验失败/`found:false` 的加载不记录。

4. 可选：若未来 `load_skill` 支持卸载/切换技能，调用 `runtimeGuard.noteSkillUnloaded(sessionId, name)`；会话销毁由 `install(ctx)` 注册的 `session/disposed` 自动清理，插件卸载由 `disposers` 调用 `install` 返回的 disposer 清理。

`package.json` 的 `files` 已包含 `lib/*.js`，无需为 `lib/runtime-guard.js` 额外改发布配置；仅需把 `node test/runtime-guard.test.mjs` 加入 `scripts.test`（Lead 负责）。

## 5. 测试与证据

- 新增 `test/runtime-guard.test.mjs`（11 个测试，纯 Node `node:test`，不碰真实 `~/.dsh`）。
- 运行命令：`node test/runtime-guard.test.mjs`。
- 结果：**11/11 passed，exit 0**（2026-12-14）。
- 覆盖：
  - 纯策略：`assessToolCall` 对未加载会话、可信 `trusted`/`known-source` 会话不误伤；`local`/`unknown` 会话下 12 类恶意调用（SSH/AWS/.env 凭据读取与写入、curl 外传、rm -rf /、dd、terminal_send、curl|bash、iwr|iex、PowerShell 下载执行、Base64 管道）触发 `ask`；9 类安全命令/正常读写放行；`deny`/类别子集/空类别/禁用/`onlyAfterUntrustedSkill`/自定义信任等级/理由前缀；入参冻结不变。
  - 会话隔离与清理：A/B/C/D 会话互不影响、同名重载更新信任、卸载单个/整个会话、快照副本隔离、`setPolicy` 动态生效、`clearSessions`、重复卸载/reset 返回 false。
  - 真实宿主契约模拟（fake cordis waterfall + fake DSH 审批语义）：只注册到真实 `tools/pre-execute` 与 `session/disposed`；`prepend:true`；冻结的 `exec.arguments`；`exec.agent.session.id`；`ask` 下 `allowed-once` 执行、`rejected`/`cancelled`/`unavailable` 不执行且错误码正确；无 approval 服务/无 agent 时 `ask` 降级为 `APPROVAL_UNAVAILABLE`；`action:deny` 不请求审批；下游 deny 优先且本护栏先调用 `next()`；安全调用交还 `next()`；`dispose` 移除两个监听并停止拦截、幂等、可重装；过期 listener 引用不再拦截；`session/disposed` 自动清理。
  - 审计与错误隔离：审计事件字段安全（不含原始命令里的标记串）、回调抛错不影响拦截、评估异常默认放行并记错、`failClosed:true` 拒绝且不调用 `next`。
- 边界说明：上述为**依据安装版 asar 源码的契约模拟测试**；当前任务写作用域禁止改 `index.js`，因此尚未在真实桌面 profile 中完成插件加载/重载后的端到端实机验证，需 Lead 按第 4 节接线后由集成/verifier 在真实 DSH 环境复测。安装版宿主源码本身的 hook/决策/审批实现已逐行读取核对。

## 6. 残余风险与能力边界（不夸大）

1. **未接线则完全惰性**：护栏不知道 `load_skill` 是否加载过未信任技能，除非 Lead 在 `load_skill` 成功路径调用 `noteSkillLoaded`。不调用时 `untrusted` 会话为空，默认全部放行。内置 `skill` 工具（`@deepseek-ai/dsh-tool-skill`）的加载目前不在追踪范围内（本插件接管的是 `load_skill`）；若需覆盖内置工具，需要 Lead 在相应路径补记或扩展监听。
2. **不是完整沙箱，判定依赖 `guard.js` 的 `scanToolCall` 启发式**。已观察到的局限：
   - `scanToolCall` 对 shell 命令是正则/上下文启发式，可能误报引用危险文本的命令（例如 `bash` 执行 `echo "never run rm -rf / in production"` 会被其识别为 `destructive_rm_root`）；仅在已加载未信任技能的会话触发，未加载/可信会话不受影响。可用 `riskCategories`/`action` 调整，但无法根除误报。
   - 可能漏报：`scanToolCall` 对 `apply_patch` 的参数键（如 `patch`）不扫描凭据路径（已实测 `read`/`write` 的 `path` 会被覆盖，但 `apply_patch` 的补丁文本不会）；`Remove-Item -Recurse -Force C:\` 等个别 Windows 破坏命令在当前 `scanToolCall` 规则下未被识别；混淆、变量拼接、编码、非 shell/非文件类自定义工具（MCP 等）的外传或危险操作不在通用判定内。
   - 结论：护栏是纵深防御中的一层，不能替代宿主审批/沙箱/凭据最小权限；不应宣称能阻止所有恶意工具调用。
3. **`ask` 的最终结果由宿主审批决定**：有审批通道时用户可对某一次 `allowed-once`；无审批服务/无 agent/审批拒绝/取消/不可用时拒绝（由 `dsh-tools` 流水线保证）。护栏审计记录的是自身 `ask`/`deny` 决策，不记录审批后端的最终结果。
4. **会话追踪在内存中**：进程重启、插件重载/`dispose` 后记录清空；如果 `load_skill` 已在重装前加载过未信任技能，需要重新加载并再次 `noteSkillLoaded` 才会重新进入护栏。`session/disposed` 依赖宿主发出该事件；长期存活且不触发销毁的会话可用 `resetSession` 手动清理，避免长时间累积。
5. **子代理/派生会话隔离**：`exec.agent.session.id` 不同则互不继承；若父会话把未信任技能正文复制进子代理提示词，子代理会话不会自动被视为加载过该技能。是否传播属于产品策略，本模块默认严格按会话隔离（符合任务要求）。
6. **无 agent 的工具调用**：默认 `onlyAfterUntrustedSkill:true` 下无法关联会话的调用（`exec.agent` 缺失）会放行；若需覆盖可配置 `onlyAfterUntrustedSkill:false`，此时无 agent 会走 `ask` 并由宿主以 `APPROVAL_UNAVAILABLE` 拒绝。真实模型循环的 `tools/pre-execute` 调用带有 `exec.agent`（见 `dsh-workspace-changes/src/index.ts:183-184`）。
7. **信任分级不是加密证明**：`trusted`/`known-source` 来自索引/上游归因元数据；一旦某个会话加载了未信任技能并触发护栏，判定只看该会话最近一次 `noteSkillLoaded` 记录；同名技能重载会覆盖信任记录。护栏不负责验证技能内容或签名，这是 index/guard 上游职责。
