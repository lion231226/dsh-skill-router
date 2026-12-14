/**
 * dsh-skill-router — 浏览器半边：Settings → 「技能路由」健康面板。
 *
 * 真实 DSH 约定（0.3.0-rc.2 实证）：
 *  - 客户端入口是 docs/subsystems/client-modules.md §The scan 约定的 lazy-CJS bundle：
 *    `exports["./client"]` 指向本文件，内容调用 window.__ModuleLoader__.load({ id, factory(require) })。
 *  - 设置页用 `settings.section` slot 注册；`ctx.slots.inject(SLOT, () => ctx.slots.register({...}, Component))`，
 *    注册放在 ctx.effect 里跟随插件生命周期（dsh-vizro / dshmarket 同款写法）。
 *  - 数据走同源 fetch：GET /api/skill-router/health；POST /api/skill-router/release-quarantine。
 *    宿主路由显式 auth:'required'，Cookie 由浏览器同源携带；不接触任何 token。
 *  - 所有动态文本都作为 React 子节点渲染（React 自动转义）；不使用任何原始 HTML 注入接口。
 *
 * 无构建步骤：只 require('react')（壳层已注入），无第三方依赖。
 */
;(function mountSkillRouterClient() {
  'use strict'
  const NS = 'dsh-skill-router'
  const SLOT = 'settings.section'
  const SLOT_ID = 'skill-router'
  const SLOT_ORDER = 80
  const API_HEALTH = '/api/skill-router/health'
  const API_RELEASE = '/api/skill-router/release-quarantine'
  const MAX_REASON = 500

  const definition = {
    id: NS,
    factory: (require) => {
      const module = { exports: {} }
      const exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      let react
      try { react = require('react') } catch (error) { react = null }
      if (!react || typeof react.createElement !== 'function') {
        // 壳层异常时不让插件拖垮整个 web 客户端：apply 变成空操作。
        exports.apply = function applyWithoutReact() { console.warn('[' + NS + '] react is unavailable; panel stays inactive') }
        exports.inject = []
        return module.exports
      }
      const h = react.createElement
      const { useState, useEffect, useCallback } = react

      const LANG = (function detectLang() {
        try {
          if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language) return navigator.language.toLowerCase()
          if (typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.lang === 'string') return document.documentElement.lang.toLowerCase()
        } catch { /* ignore */ }
        return 'zh'
      })()
      function L(zh, en) { return LANG.indexOf('zh') === 0 ? zh : en }

      // ── 纯函数（可单测）─────────────────────────────────────────────────
      function text(value, max) {
        if (value === null || value === undefined) return ''
        let out
        try { out = typeof value === 'string' ? value : String(value) } catch { return '' }
        if (typeof max === 'number' && out.length > max) out = out.slice(0, max)
        return out
      }
      function num(value, fallback) {
        const n = Number(value)
        return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback)
      }
      function list(value) { return Array.isArray(value) ? value : [] }
      function formatPercent(rate) {
        const r = Math.max(0, Math.min(1, num(rate, 0)))
        return Math.round(r * 100) + '%'
      }
      function formatTime(value) {
        const raw = text(value)
        if (!raw) return '—'
        const d = new Date(raw)
        if (Number.isNaN(d.getTime())) return raw
        const p = (n) => String(n).padStart(2, '0')
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
      }
      function shortCommit(sha) {
        const s = text(sha)
        return s ? s.slice(0, 10) : '—'
      }
      function makeError(message, status, code) {
        const e = new Error(message)
        e.status = status || 0
        e.code = code || ''
        return e
      }
      async function parseError(res) {
        let body = null
        try { body = await res.json() } catch { body = null }
        const msg = body && typeof body.error === 'string' && body.error
          ? body.error
          : (res.status === 401 || res.status === 403
            ? L('会话未认证或无权访问，请刷新页面或重新登录', 'Session is not authenticated or not allowed; refresh or sign in again')
            : 'HTTP ' + res.status)
        return makeError(msg, res.status, body && body.code ? String(body.code) : '')
      }
      async function requestHealth(fetchImpl) {
        const f = fetchImpl || (typeof fetch === 'function' ? fetch : null)
        if (typeof f !== 'function') throw makeError(L('浏览器未提供 fetch', 'fetch is unavailable'), 0, 'fetch_unavailable')
        let res
        try {
          res = await f(API_HEALTH, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin' })
        } catch (error) { throw makeError(text(error && error.message ? error.message : error) || L('网络请求失败', 'Network request failed'), 0, 'network_error') }
        if (!res || !res.ok) throw await parseError(res)
        let body
        try { body = await res.json() } catch { throw makeError(L('宿主返回的不是合法 JSON', 'Host returned invalid JSON'), res.status, 'invalid_response') }
        if (!body || typeof body !== 'object' || body.ok !== true) throw makeError(L('宿主返回了无法识别的健康数据', 'Host returned an unrecognized health payload'), res.status, 'invalid_response')
        return body
      }
      async function requestRelease(payload, fetchImpl) {
        const f = fetchImpl || (typeof fetch === 'function' ? fetch : null)
        if (typeof f !== 'function') throw makeError(L('浏览器未提供 fetch', 'fetch is unavailable'), 0, 'fetch_unavailable')
        let res
        try {
          res = await f(API_RELEASE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify(payload),
          })
        } catch (error) { throw makeError(text(error && error.message ? error.message : error) || L('网络请求失败', 'Network request failed'), 0, 'network_error') }
        if (!res || !res.ok) throw await parseError(res)
        let body
        try { body = await res.json() } catch { throw makeError(L('宿主返回的不是合法 JSON', 'Host returned invalid JSON'), res.status, 'invalid_response') }
        if (!body || typeof body !== 'object') throw makeError(L('宿主返回了无法识别的结果', 'Host returned an unrecognized result'), res.status, 'invalid_response')
        if (body.ok !== true) {
          const e = makeError(text(body.error) || L('释放失败', 'Release failed'), res.status, text(body.code))
          e.body = body
          throw e
        }
        return body
      }
      function friendlyError(error) {
        const status = num(error && error.status, 0)
        const code = text(error && error.code)
        const msg = text(error && error.message)
        if (status === 401) return L('未认证或登录已过期，请刷新页面或重新登录后再试', 'Not authenticated or the session expired; refresh or sign in again')
        if (status === 403) return code === 'untrusted_origin' ? L('请求被来源校验拒绝（仅允许 DSH 同源窗口）', 'Request rejected by the origin check (DSH same-origin window only)') : L('没有权限执行该操作', 'You do not have permission to perform this action')
        if (status === 404 && code === 'not_quarantined') return L('该技能已不在隔离区，已刷新列表', 'This skill is no longer quarantined; the list was refreshed')
        if (status === 413) return L('提交内容过大', 'Request body is too large')
        if (status === 503 && code !== 'release_unavailable') return L('宿主服务暂时不可用，请稍后重试', 'Host service is temporarily unavailable; try again later')
        if (code === 'release_unavailable') return msg || L('宿主未接入重建索引回调，暂时不能释放隔离', 'The host has not wired index rebuild yet; release is unavailable')
        if (status === 0) return L('无法连接 DSH 宿主：', 'Cannot reach the DSH host: ') + (msg || L('网络错误', 'network error'))
        return msg || L('请求失败（HTTP ', 'Request failed (HTTP ') + status + ')'
      }
      function summarizeDrift(drift) {
        const d = drift && typeof drift === 'object' ? drift : {}
        const m = num(d.missingCount, list(d.missing).length)
        const s = num(d.staleCount, list(d.stale).length)
        const u = num(d.unindexedArchivedCount, list(d.unindexedArchived).length)
        const total = num(d.total, m + s + u)
        if (total === 0) return { clean: true, text: L('无漂移', 'No drift') }
        return {
          clean: false,
          text: L('缺失 ' + m + ' · 过期 ' + s + ' · 漏收 ' + u, 'Missing ' + m + ' · Stale ' + s + ' · Unindexed ' + u),
        }
      }

      // ── 视觉 token：只使用 DSH 已存在的 --dsw-alias-*，带中性回退值 ───────
      const T = {
        text: 'var(--dsw-alias-label-primary, #1f2328)',
        text2: 'var(--dsw-alias-label-secondary, #59636e)',
        dim: 'var(--dsw-alias-label-tertiary, #818b98)',
        bg: 'var(--dsw-alias-bg-base, transparent)',
        card: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06)))',
        cardStroke: 'var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1, rgba(127,127,127,.28)))',
        border: 'var(--dsw-alias-border-l2, rgba(127,127,127,.34))',
        accent: 'var(--dsw-alias-brand-primary, #4d6bfe)',
        accentFill: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe))',
        accentHover: 'var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #4059db))',
        accentText: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
        hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12))',
        ok: 'var(--dsw-alias-state-success-primary, #1a7f37)',
        okBg: 'var(--dsw-alias-state-success-tertiary, rgba(26,127,55,.10))',
        warn: 'var(--dsw-alias-state-warn-primary, #9a6700)',
        warnBg: 'var(--dsw-alias-state-warn-tertiary, rgba(154,103,0,.10))',
        err: 'var(--dsw-alias-state-error-primary, #cf222e)',
        errBg: 'rgba(207,34,46,.08)',
        codeBg: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,.12))',
      }

      const S = {
        root: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '20px 24px 32px', color: T.text, width: '100%', maxWidth: '980px', boxSizing: 'border-box', fontSize: '13px', lineHeight: '1.55' },
        header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
        titleWrap: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '220px', flex: '1 1 260px' },
        title: { margin: '0', fontSize: '18px', fontWeight: 500, lineHeight: '1.3', color: T.text },
        subtitle: { margin: '0', fontSize: '13px', color: T.text2 },
        headerActions: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        section: { background: T.card, border: '1px solid ' + T.cardStroke, borderRadius: '12px', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' },
        sectionHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
        sectionTitle: { margin: '0', fontSize: '14px', fontWeight: 500, color: T.text },
        sectionSub: { margin: '0', fontSize: '12px', color: T.dim },
        grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(136px, 1fr))', gap: '10px' },
        stat: { background: T.card, border: '1px solid ' + T.cardStroke, borderRadius: '10px', padding: '11px 12px', display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
        statLabel: { fontSize: '12px', color: T.text2 },
        statValue: { fontSize: '21px', fontWeight: 500, lineHeight: '1.25', color: T.text, fontVariantNumeric: 'tabular-nums' },
        statSub: { fontSize: '12px', color: T.dim, overflowWrap: 'anywhere' },
        row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
        col: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 },
        muted: { margin: '0', color: T.text2, fontSize: '13px' },
        dim: { margin: '0', color: T.dim, fontSize: '12px' },
        mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '12px', overflowWrap: 'anywhere', wordBreak: 'break-word' },
        code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '12px', background: T.codeBg, borderRadius: '5px', padding: '1px 6px', overflowWrap: 'anywhere', wordBreak: 'break-word' },
        empty: { margin: '0', padding: '14px 12px', border: '1px dashed ' + T.border, borderRadius: '10px', color: T.text2, textAlign: 'center', fontSize: '13px' },
        notice: (kind) => ({
          borderRadius: '9px', padding: '9px 12px', fontSize: '13px', display: 'flex', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap', border: '1px solid ' + (kind === 'error' ? T.err : kind === 'warn' ? T.warn : kind === 'ok' ? T.ok : T.border),
          background: kind === 'error' ? T.errBg : kind === 'warn' ? T.warnBg : kind === 'ok' ? T.okBg : T.codeBg,
          color: kind === 'error' ? T.err : kind === 'warn' ? T.warn : T.text, overflowWrap: 'anywhere',
        }),
        btn: (primary) => ({
          appearance: 'none', font: 'inherit', fontSize: '12px', lineHeight: '1.4', padding: '5px 11px', borderRadius: '7px', cursor: 'pointer',
          border: '1px solid ' + (primary ? 'transparent' : T.border),
          background: primary ? T.accentFill : 'transparent', color: primary ? T.accentText : T.text,
          whiteSpace: 'nowrap',
        }),
        input: { font: 'inherit', fontSize: '13px', lineHeight: '1.45', color: T.text, background: T.bg, border: '1px solid ' + T.border, borderRadius: '7px', padding: '7px 9px', width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: '58px' },
        item: { border: '1px solid ' + T.border, borderRadius: '10px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px', background: T.bg, minWidth: 0 },
        label: { fontSize: '12px', color: T.text2, display: 'block' },
        listRow: { display: 'flex', gap: '8px', padding: '6px 0', borderTop: '1px solid ' + T.cardStroke, flexWrap: 'wrap', alignItems: 'baseline', fontSize: '12px' },
        pill: (tone) => ({
          display: 'inline-flex', alignItems: 'center', fontSize: '11px', lineHeight: '1.5', padding: '1px 8px', borderRadius: '999px', whiteSpace: 'nowrap',
          border: '1px solid ' + (tone === 'ok' ? T.ok : tone === 'warn' ? T.warn : tone === 'err' ? T.err : T.border),
          color: tone === 'ok' ? T.ok : tone === 'warn' ? T.warn : tone === 'err' ? T.err : T.text2,
          background: tone === 'ok' ? T.okBg : tone === 'warn' ? T.warnBg : 'transparent',
        }),
        btnHover: { background: T.hover },
        linkBtn: { appearance: 'none', border: 'none', background: 'transparent', color: T.accent, cursor: 'pointer', font: 'inherit', fontSize: '12px', padding: '4px 6px', borderRadius: '6px' },
      }

      // ── 小组件 ──────────────────────────────────────────────────────────
      function Btn(props) {
        const [hover, setHover] = useState(false)
        const primary = props.primary === true
        const disabled = props.disabled === true
        const style = Object.assign({}, S.btn(primary), props.style || {})
        if (!disabled && props.danger !== true) {
          if (primary && hover) style.background = T.accentHover
          if (!primary && hover) style.background = T.hover
        }
        if (disabled) { style.opacity = 0.5; style.cursor = 'not-allowed' }
        return h('button', {
          type: 'button', onClick: disabled ? undefined : props.onClick, disabled, title: props.title,
          'aria-expanded': props.expanded, 'aria-controls': props.controls, style,
          onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false),
        }, props.children)
      }
      function Pill(props) { return h('span', { style: S.pill(props.tone || 'neutral') }, props.children) }
      function Notice(props) {
        return h('div', { role: props.kind === 'error' ? 'alert' : 'status', style: S.notice(props.kind || 'info') },
          h('span', { style: { flex: '1 1 220px', minWidth: 0 } }, props.children))
      }
      function Section(props) {
        return h('section', { style: S.section },
          h('div', { style: S.sectionHead },
            h('h3', { style: S.sectionTitle }, props.title),
            props.subtitle ? h('p', { style: S.sectionSub }, props.subtitle) : null),
          props.children)
      }
      function StatCard(props) {
        return h('div', { style: S.stat },
          h('span', { style: S.statLabel }, props.label),
          h('span', { style: Object.assign({}, S.statValue, props.tone === 'warn' ? { color: T.warn } : props.tone === 'err' ? { color: T.err } : props.tone === 'ok' ? { color: T.ok } : {}) }, props.value),
          props.sub ? h('span', { style: S.statSub }, props.sub) : null)
      }

      // ── 主面板 ──────────────────────────────────────────────────────────
      function SkillRouterPanel() {
        const [data, setData] = useState(null)
        const [loading, setLoading] = useState(true)
        const [refreshing, setRefreshing] = useState(false)
        const [error, setError] = useState(null)
        const [tick, setTick] = useState(0)
        const [openName, setOpenName] = useState(null)
        const [reason, setReason] = useState('')
        const [confirmed, setConfirmed] = useState(false)
        const [releasing, setReleasing] = useState(null)
        const [opNote, setOpNote] = useState(null)

        useEffect(() => {
          let alive = true
          let isFirst = true
          // 初次加载显示整页 loading；已有数据时刷新保留内容，只在按钮上显示刷新中。
          setRefreshing(true)
          requestHealth().then((body) => {
            if (!alive) return
            setData(body); setError(null); setLoading(false); setRefreshing(false)
          }).catch((err) => {
            if (!alive) return
            setError({ message: friendlyError(err), status: num(err && err.status), code: text(err && err.code) })
            setLoading(false); setRefreshing(false)
          })
          return () => { alive = false }
        }, [tick])

        const refresh = useCallback(() => setTick((n) => n + 1), [])
        const toggleForm = useCallback((name) => {
          setOpenName((prev) => prev === name ? null : name)
          setReason(''); setConfirmed(false); setOpNote(null)
        }, [])
        const doRelease = useCallback(async (name) => {
          const r = text(reason).trim()
          if (!r) { setOpNote({ kind: 'error', text: L('请先填写释放理由', 'Enter a release reason first') }); return }
          if (r.length > MAX_REASON) { setOpNote({ kind: 'error', text: L('释放理由不能超过 ' + MAX_REASON + ' 个字符', 'Reason cannot exceed ' + MAX_REASON + ' characters') }); return }
          if (!confirmed) { setOpNote({ kind: 'error', text: L('请先勾选确认：已审查/修复并了解会重新扫描', 'Please confirm you reviewed/fixed the skill and understand it will be rescanned') }); return }
          setReleasing(name); setOpNote(null)
          try {
            const res = await requestRelease({ name, reason: r, confirm: true })
            setOpNote({
              kind: res.requarantined === true ? 'warn' : 'ok',
              text: text(res.message) || (res.requarantined === true
                ? L('已释放并重建，但仍被扫描判定为高风险，已重新隔离', 'Released and rebuilt, but it still scans as high risk and was quarantined again')
                : L('已释放并重建索引', 'Released and index rebuilt')),
            })
            setOpenName(null); setReason(''); setConfirmed(false)
            refresh()
          } catch (err) {
            setOpNote({ kind: 'error', text: friendlyError(err) })
            if (err && err.status === 404 && err.code === 'not_quarantined') refresh()
          } finally {
            setReleasing(null)
          }
        }, [reason, confirmed, refresh])

        const refreshBtn = h(Btn, { onClick: refresh, disabled: refreshing || loading === true },
          refreshing ? L('刷新中…', 'Refreshing…') : L('刷新', 'Refresh'))

        // 初次加载
        if (data === null && loading) {
          return h('div', { style: S.root, 'aria-busy': 'true' },
            h('div', { style: S.header },
              h('div', { style: S.titleWrap },
                h('h2', { style: S.title }, L('技能路由', 'Skill Router')),
                h('p', { style: S.subtitle }, L('dsh-skill-router 健康面板', 'dsh-skill-router health panel')))),
            h(Notice, { kind: 'info' }, L('正在读取健康状态…', 'Loading health status…')),
            h('div', { style: S.grid },
              [0, 1, 2, 3].map((i) => h('div', { key: i, style: Object.assign({}, S.stat, { opacity: 0.55 }) },
                h('span', { style: { height: '12px', width: '56px', background: T.border, borderRadius: '4px' } }),
                h('span', { style: { height: '20px', width: '88px', background: T.border, borderRadius: '4px', marginTop: '4px' } })))))
        }
        // 没有任何数据的失败态
        if (data === null) {
          const status = error ? error.status : 0
          const hint = status === 401 || status === 403
            ? L('当前 DSH 会话未通过认证或无权访问该设置页接口。请刷新页面或重新登录后再试。', 'This DSH session is not authenticated or lacks access. Refresh the page or sign in again.')
            : status === 503
              ? L('宿主还没有提供这条路由：请确认插件已启用并重启 DSH 桌面端/网页端。', 'The host does not expose this route yet: make sure the plugin is enabled and restart DSH.')
              : L('请确认 DSH 正在运行且 dsh-skill-router 已启用；如果刚更新插件，请刷新页面。', 'Make sure DSH is running and dsh-skill-router is enabled; refresh after updating the plugin.')
          return h('div', { style: S.root },
            h('div', { style: S.header },
              h('div', { style: S.titleWrap },
                h('h2', { style: S.title }, L('技能路由', 'Skill Router')),
                h('p', { style: S.subtitle }, L('dsh-skill-router 健康面板', 'dsh-skill-router health panel'))),
              refreshBtn),
            h('div', { role: 'alert', style: Object.assign({}, S.notice('error'), { flexDirection: 'column', gap: '6px' }) },
              h('strong', { style: { fontWeight: 500 } }, L('无法读取技能路由健康状态', 'Cannot load the skill-router health status')),
              h('span', null, text(error && error.message) || L('未知错误', 'Unknown error')),
              h('span', { style: { fontSize: '12px', opacity: 0.9 } }, hint)),
            h(Btn, { primary: true, onClick: refresh, disabled: refreshing, style: { alignSelf: 'flex-start' } }, refreshing ? L('重试中…', 'Retrying…') : L('重试', 'Retry')))
        }

        // 防御性取值：宿主异常数据也不让组件抛错
        const d = data && typeof data === 'object' ? data : {}
        const idx = d.index && typeof d.index === 'object' ? d.index : {}
        const disk = d.disk && typeof d.disk === 'object' ? d.disk : {}
        const drift = d.drift && typeof d.drift === 'object' ? d.drift : {}
        const quarantine = d.quarantine && typeof d.quarantine === 'object' ? d.quarantine : {}
        const qItems = list(quarantine.items).filter((it) => it && typeof it === 'object')
        const qCount = num(quarantine.count, qItems.length)
        const guard = d.guard && typeof d.guard === 'object' ? d.guard : {}
        const sources = d.sources && typeof d.sources === 'object' ? d.sources : {}
        const roots = list(sources.roots).filter((r) => r && typeof r === 'object')
        const upstreams = list(sources.upstreams).filter((u) => u && typeof u === 'object')
        const auditRecent = list(d.audit && d.audit.recent).filter((e) => e && typeof e === 'object')
        const feedback = d.feedback && typeof d.feedback === 'object' ? d.feedback : {}
        const runtime = d.runtime && typeof d.runtime === 'object' ? d.runtime : {}
        const warnings = list(d.warnings).map((x) => text(x)).filter(Boolean)
        const driftSummary = summarizeDrift(drift)
        const indexCount = num(idx.count, 0)
        const flagged = num(idx.flagged, num(quarantine.flagged, 0))
        const auditCount = auditRecent.length
        const fbTotal = num(feedback.total, 0)
        const fbAvailable = feedback.available === true && fbTotal > 0
        const fbRate = formatPercent(feedback.helpfulRate)
        const healthTone = qCount > 0 || !driftSummary.clean || quarantine.mismatch === true ? 'warn' : 'ok'

        const children = []
        // 头部
        children.push(h('div', { key: 'header', style: S.header },
          h('div', { style: S.titleWrap },
            h('div', { style: S.row },
              h('h2', { style: S.title }, L('技能路由', 'Skill Router')),
              h(Pill, { tone: healthTone }, qCount > 0 ? L('有隔离项', 'Quarantined: ' + qCount) : !driftSummary.clean ? L('索引需关注', 'Index needs attention') : L('正常', 'Healthy')),
              flagged > 0 ? h(Pill, { tone: 'warn' }, L('索引标记隔离 ' + flagged, 'Flagged ' + flagged)) : null),
            h('p', { style: S.subtitle }, L('索引、漂移、隔离、来源、审计与反馈的一站式健康面板', 'Index, drift, quarantine, sources, audit and feedback in one health panel'))),
          h('div', { style: S.headerActions },
            h('span', { style: S.code, title: L('dsh-skill-router 版本', 'dsh-skill-router version') }, 'v' + text(d.version || '0.0.0')),
            refreshBtn)))

        if (error) {
          children.push(h(Notice, { key: 'refresh-error', kind: 'error' }, L('刷新失败（显示的是上次成功的数据）：', 'Refresh failed (showing the last successful data): ') + text(error.message)))
        }
        if (warnings.length) {
          children.push(h(Notice, { key: 'warnings', kind: 'warn' }, L('部分数据读取失败：', 'Some data could not be read: ') + warnings.join('；')))
        }

        // 概览卡片
        children.push(h('div', { key: 'stats', style: S.grid },
          h(StatCard, { label: L('索引条目', 'Indexed skills'), value: String(indexCount), sub: L('隔离标记 ' + flagged + ' 条', 'Flagged ' + flagged) }),
          h(StatCard, { label: L('索引漂移', 'Index drift'), value: String(num(drift.total, 0)), tone: driftSummary.clean ? 'ok' : 'warn', sub: driftSummary.text }),
          h(StatCard, { label: L('隔离技能', 'Quarantined'), value: String(qCount), tone: qCount > 0 ? 'warn' : 'ok', sub: quarantine.mismatch === true ? L('与索引标记不一致（' + flagged + '）', 'Mismatch with index flag (' + flagged + ')') : L('静态扫描判定 block', 'Blocked by static scan') }),
          h(StatCard, { label: L('技能来源', 'Skill sources'), value: String(roots.length), sub: L('上游 ' + upstreams.length + ' 个 · 归因 ' + num(sources.attributionCount, 0) + ' 个名称', 'Upstreams ' + upstreams.length + ' · attributed ' + num(sources.attributionCount, 0)) }),
          h(StatCard, { label: L('最近审计', 'Recent audit'), value: String(auditCount), sub: L('显示最近 ' + auditCount + ' 条事件', 'Last ' + auditCount + ' events') }),
          h(StatCard, { label: L('反馈统计', 'Feedback'), value: fbAvailable ? fbRate : '—', sub: fbAvailable ? L(fbTotal + ' 条反馈 · boost ' + num(feedback.boostedSkills, 0) + ' 个技能', fbTotal + ' responses · ' + num(feedback.boostedSkills, 0) + ' boosted') : L('暂无反馈数据', 'No feedback yet') })))

        // 隔离区 + 释放
        const qChildren = []
        if (opNote) qChildren.push(h(Notice, { key: 'op-note', kind: opNote.kind === 'ok' ? 'ok' : opNote.kind === 'error' ? 'error' : 'warn' }, opNote.text))
        if (quarantine.mismatch === true) {
          qChildren.push(h(Notice, { key: 'mismatch', kind: 'warn' }, L('隔离区 ' + qCount + ' 项与索引隔离标记 ' + flagged + ' 条不一致：建议重建索引收敛。', 'Quarantine has ' + qCount + ' items but the index flags ' + flagged + '; rebuild the index to converge.')))
        }
        if (qItems.length === 0) {
          qChildren.push(h('p', { key: 'q-empty', style: S.empty }, L('当前没有隔离技能；安全守卫发现的高风险技能会出现在这里。', 'No skills are quarantined. High-risk skills found by the guard will appear here.')))
        } else {
          for (let i = 0; i < qItems.length; i++) {
            const it = qItems[i]
            const name = text(it.name, 128)
            const open = openName === name
            const busy = releasing === name
            const findingsList = list(it.findings).filter((f) => f && typeof f === 'object')
            const risk = it.riskScore === null || it.riskScore === undefined ? null : num(it.riskScore)
            const riskTone = risk === null ? 'neutral' : risk >= 50 ? 'err' : 'warn'
            const reasonId = 'dsr-release-reason-' + i
            const confirmId = 'dsr-release-confirm-' + i
            const formId = 'dsr-release-form-' + i
            const itemRows = []
            itemRows.push(h('div', { key: 'top', style: Object.assign({}, S.row, { justifyContent: 'space-between', alignItems: 'flex-start' }) },
              h('div', { style: Object.assign({}, S.row, { minWidth: 0, flex: '1 1 180px' }) },
                h('code', { style: { fontFamily: S.mono.fontFamily, fontSize: '14px', overflowWrap: 'anywhere', color: T.text } }, name || L('（未命名）', '(unnamed)')),
                risk !== null ? h(Pill, { tone: riskTone }, L('风险分 ' + risk, 'Risk ' + risk)) : null,
                it.verdict ? h(Pill, { tone: 'neutral' }, text(it.verdict)) : null),
              h(Btn, {
                onClick: () => toggleForm(name), expanded: open, controls: formId,
                disabled: busy || releasing !== null || (d.capabilities && d.capabilities.release === false),
                title: d.capabilities && d.capabilities.release === false
                  ? L('宿主尚未注入重建索引回调，暂时不能从面板释放', 'The host has not wired index rebuild yet; release is unavailable')
                  : L('需要确认并填写理由；释放后会重建并重新扫描', 'Requires confirmation and a reason; rebuilding rescans it'),
              }, open ? L('收起', 'Collapse') : L('释放隔离…', 'Release…'))))
            itemRows.push(h('p', { key: 'reason', style: S.muted },
              h('span', { style: { color: T.dim } }, L('隔离原因：', 'Quarantine reason: ')), text(it.reason) || L('（未记录）', '(not recorded)')))
            const meta = []
            if (it.quarantinedAt) meta.push(h('span', { key: 't' }, L('隔离于 ', 'Quarantined ') + text(formatTime(it.quarantinedAt))))
            if (it.path) meta.push(h('code', { key: 'p', style: S.code }, text(it.path)))
            if (meta.length) itemRows.push(h('div', { key: 'meta', style: Object.assign({}, S.row, { gap: '6px' }) }, meta))
            if (findingsList.length) {
              itemRows.push(h('div', { key: 'findings', style: S.col },
                h('span', { style: S.dim }, L('扫描发现（前 ' + Math.min(findingsList.length, 6) + ' 条）', 'Scan findings (first ' + Math.min(findingsList.length, 6) + ')')),
                ...findingsList.slice(0, 6).map((f, fi) => h('div', { key: fi, style: { fontSize: '12px', color: T.text2, overflowWrap: 'anywhere' } },
                  h('code', { style: S.code }, text(f.id) || L('规则', 'rule')),
                  f.severity ? ' · ' + text(f.severity) : '',
                  f.message ? ' — ' + text(f.message) : '',
                  f.file ? ' · ' + text(f.file) + (f.line !== null && f.line !== undefined ? ':' + num(f.line) : '') : ''))))
            } else {
              itemRows.push(h('p', { key: 'nofindings', style: S.dim }, L('没有记录扫描明细', 'No scan details recorded')))
            }
            if (open) {
              const trimmedLen = text(reason).trim().length
              const canSubmit = !busy && confirmed && trimmedLen > 0 && trimmedLen <= MAX_REASON && releasing === null
              itemRows.push(h('div', { key: 'form', id: formId, style: Object.assign({}, S.col, { gap: '8px', borderTop: '1px solid ' + T.cardStroke, paddingTop: '10px', marginTop: '2px' }) },
                h('label', { htmlFor: reasonId, style: S.label }, L('释放理由（必填，会写入审计，最多 ' + MAX_REASON + ' 字）', 'Release reason (required, written to audit, max ' + MAX_REASON + ' chars)')),
                h('textarea', {
                  id: reasonId, value: reason, rows: 2, maxLength: MAX_REASON, disabled: busy,
                  placeholder: L('例如：已审查并修复了外部下载脚本，改为本地只读说明', 'e.g. reviewed and removed the external download script'),
                  onChange: (e) => setReason(text(e && e.target ? e.target.value : '')),
                  style: S.input,
                }),
                h('label', { htmlFor: confirmId, style: { display: 'flex', alignItems: 'flex-start', gap: '7px', fontSize: '12px', color: T.text2, cursor: 'pointer' } },
                  h('input', { id: confirmId, type: 'checkbox', checked: confirmed, disabled: busy, onChange: (e) => setConfirmed(Boolean(e && e.target && e.target.checked)), style: { marginTop: '3px', flex: 'none' } }),
                  h('span', null, L('我确认已审查/修复该技能；释放后立即重建索引并重新静态扫描，若仍有高危内容会被再次隔离。', 'I confirm I reviewed/fixed this skill. Release immediately rebuilds the index and rescans it; high-risk content will be quarantined again.'))),
                h('div', { style: Object.assign({}, S.row, { gap: '8px' }) },
                  h(Btn, { primary: true, onClick: () => doRelease(name), disabled: !canSubmit, title: canSubmit ? undefined : L('请填写理由并勾选确认', 'Enter a reason and tick the confirmation') }, busy ? L('正在释放并重建索引…', 'Releasing and rebuilding…') : L('确认释放并重建', 'Confirm release & rebuild')),
                  h(Btn, { onClick: () => toggleForm(name), disabled: busy }, L('取消', 'Cancel')),
                  h('span', { style: S.dim }, trimmedLen + '/' + MAX_REASON))))
            }
            qChildren.push(h('div', { key: 'q-' + i, style: Object.assign({}, S.item, busy ? { opacity: 0.85 } : {}) }, itemRows))
          }
        }
        children.push(h(Section, { key: 'quarantine', title: L('隔离技能', 'Quarantined skills'), subtitle: L('释放必须填写理由并确认；重建后仍危险会再次被隔离', 'Release requires a reason and confirmation; still-dangerous skills are quarantined again') }, qChildren))

        // 索引 / 漂移
        const driftChildren = []
        if (indexCount === 0) {
          driftChildren.push(h(Notice, { key: 'index-empty', kind: 'info' }, L('索引为空或尚未建立。调用 rebuild_skill_index（或让 agent 重建）后这里会出现数据。', 'The index is empty or not built yet. Run rebuild_skill_index to populate it.')))
        }
        if (driftSummary.clean) {
          driftChildren.push(h('p', { key: 'drift-clean', style: S.muted }, L('索引与磁盘一致，没有缺失、过期或漏收的归档技能。', 'The index matches disk: no missing, stale or unindexed archived skills.')))
        } else {
          const blocks = []
          if (list(drift.missing).length) blocks.push(h('div', { key: 'm', style: S.col },
            h('span', { style: S.dim }, L('索引中但磁盘缺失（' + num(drift.missingCount, list(drift.missing).length) + '）', 'In index but missing on disk (' + num(drift.missingCount, list(drift.missing).length) + ')')),
            h('div', { style: S.row }, list(drift.missing).map((n, i) => h('code', { key: i, style: S.code }, text(n, 128))))))
          if (list(drift.stale).length) blocks.push(h('div', { key: 's', style: S.col },
            h('span', { style: S.dim }, L('内容哈希过期（' + num(drift.staleCount, list(drift.stale).length) + '）', 'Stale content hash (' + num(drift.staleCount, list(drift.stale).length) + ')')),
            h('div', { style: S.row }, list(drift.stale).map((n, i) => h('code', { key: i, style: S.code }, text(n, 128))))))
          if (list(drift.unindexedArchived).length) blocks.push(h('div', { key: 'u', style: S.col },
            h('span', { style: S.dim }, L('磁盘已归档但索引漏收（' + num(drift.unindexedArchivedCount, list(drift.unindexedArchived).length) + '）', 'Archived on disk but not indexed (' + num(drift.unindexedArchivedCount, list(drift.unindexedArchived).length) + ')')),
            h('div', { style: S.row }, list(drift.unindexedArchived).map((n, i) => h('code', { key: i, style: S.code }, text(n, 128))))))
          driftChildren.push(...blocks)
        }
        if (num(drift.unhashed, num(idx.unhashed, 0)) > 0) {
          driftChildren.push(h(Notice, { key: 'unhashed', kind: 'warn' }, L('旧索引：' + num(drift.unhashed, num(idx.unhashed, 0)) + ' 条缺少 sha256，load_skill 会拒绝加载，请重建索引升级。', num(drift.unhashed, num(idx.unhashed, 0)) + ' entries lack sha256; load_skill will refuse them. Rebuild the index.')))
        }
        driftChildren.push(h('div', { key: 'index-meta', style: S.row },
          h('span', { style: S.dim }, L('索引文件：', 'Index file: ')), h('code', { style: S.code }, text(idx.source) || L('（无）', '(none)')),
          h('span', { style: S.dim }, L('更新时间：', 'Updated: ')), h('span', { style: { fontSize: '12px', color: T.text2 } }, idx.updatedAt ? formatTime(idx.updatedAt) : L('未知', 'unknown')),
          h('span', { style: S.dim }, L('磁盘技能：' + num(disk.total, 0) + '（归档 ' + num(disk.archived, 0) + '）', 'On disk: ' + num(disk.total, 0) + ' (' + num(disk.archived, 0) + ' archived)')),
          h('span', { style: S.dim }, L('用户根 ' + num(disk.userRoots, 0) + ' · 项目根 ' + num(disk.projectRoots, 0), 'User roots ' + num(disk.userRoots, 0) + ' · project roots ' + num(disk.projectRoots, 0)))))
        children.push(h(Section, { key: 'drift', title: L('索引与漂移', 'Index & drift'), subtitle: L('doctor 同口径：索引条目、缺失、哈希过期、漏收', 'Same checks as doctor: index entries, missing, stale and unindexed') }, driftChildren))

        // 来源
        const srcChildren = []
        srcChildren.push(h('p', { key: 'cfg', style: S.muted },
          h('span', { style: { color: T.dim } }, L('配置文件：', 'Config: ')), h('code', { style: S.code }, text(sources.configPath) || L('（未知）', '(unknown)')),
          ' · ' + (sources.available === false ? L('不可用', 'unavailable') : sources.configExists ? L('存在', 'present') : L('不存在，使用默认值', 'absent, using defaults')),
          sources.configOk === false ? ' · ' + L('配置无效：', 'invalid: ') + text(sources.configError) : ''))
        const rootRows = roots.map((r, i) => h('div', { key: 'r' + i, style: S.listRow },
          h(Pill, { tone: 'neutral' }, '[' + (text(r.scope) || 'user') + ']'),
          h('strong', { style: { fontWeight: 500 } }, text(r.id) || L('（未命名）', '(unnamed)')),
          h('span', { style: { color: T.text2 } }, r.exists === false ? L('不存在', 'missing') : L(num(r.skillCount) + ' 个技能目录', num(r.skillCount) + ' skill dirs')),
          r.disabled === true ? h(Pill, { tone: 'warn' }, L('已禁用', 'disabled')) : null,
          h('code', { style: Object.assign({}, S.code, { flex: '1 1 100%' }) }, text(r.dir))))
        srcChildren.push(h('div', { key: 'roots', style: S.col },
          h('span', { style: S.dim }, L('技能根（项目优先，共 ' + roots.length + ' 个）', 'Skill roots (project first, ' + roots.length + ')')),
          roots.length === 0 ? h('p', { style: S.dim }, L('没有可用的技能根', 'No skill roots')) : h('div', { style: S.col }, rootRows)))
        const upstreamRows = upstreams.map((u, i) => h('div', { key: 'u' + i, style: S.listRow },
          h('strong', { style: { fontWeight: 500 } }, text(u.id) || L('（未命名）', '(unnamed)')),
          h('code', { style: S.code }, text(u.repo) + (u.subdir ? '#' + text(u.subdir) : '')),
          h('span', { style: { color: T.text2 } }, '@' + shortCommit(u.commit)),
          u.version ? h('span', { style: { color: T.text2 } }, 'v' + text(u.version)) : null,
          h('span', { style: { color: T.text2 } }, L(num(u.nameCount) + ' 个技能', num(u.nameCount) + ' skills')),
          u.disabled === true ? h(Pill, { tone: 'warn' }, L('已禁用', 'disabled')) : null))
        srcChildren.push(h('div', { key: 'upstreams', style: S.col },
          h('span', { style: S.dim }, L('上游仓库（upstreams.json，共 ' + upstreams.length + ' 个，归因 ' + num(sources.attributionCount, 0) + ' 个技能名）', 'Upstreams (upstreams.json, ' + upstreams.length + ', ' + num(sources.attributionCount, 0) + ' attributed names)')),
          upstreams.length === 0 ? h('p', { style: S.dim }, L('未找到上游归因记录', 'No upstream attribution found')) : h('div', { style: S.col }, upstreamRows)))
        if (list(sources.disabledSources).length || list(sources.disabledRoots).length) {
          srcChildren.push(h('p', { key: 'disabled', style: S.dim },
            list(sources.disabledSources).length ? L('已禁用上游：', 'Disabled upstreams: ') + list(sources.disabledSources).map((x) => text(x)).join('、') + '　' : '',
            list(sources.disabledRoots).length ? L('已禁用根：', 'Disabled roots: ') + list(sources.disabledRoots).map((x) => text(x)).join('、') : ''))
        }
        children.push(h(Section, { key: 'sources', title: L('技能来源', 'Skill sources'), subtitle: L('用户级/项目级根、上游锁定 commit 与禁用项', 'User/project roots, pinned upstream commits and disabled entries') }, srcChildren))

        // 最近审计
        const auditChildren = []
        if (auditRecent.length === 0) {
          auditChildren.push(h('p', { key: 'audit-empty', style: S.empty }, L('暂无审计记录；路由、重建、加载与隔离释放等事件会记录在这里。', 'No audit events yet; routing, rebuilds, loads and quarantine releases will appear here.')))
        } else {
          auditChildren.push(h('div', { key: 'audit-list', style: S.col },
            ...auditRecent.slice().reverse().map((e, i) => {
              const parts = []
              if (e.name) parts.push(h('code', { key: 'n', style: S.code }, text(e.name, 128)))
              if (e.reason) parts.push(h('span', { key: 'r' }, L('理由：', 'reason: ') + text(e.reason)))
              if (e.source) parts.push(h('span', { key: 's' }, 'source=' + text(e.source)))
              if (e.via) parts.push(h('span', { key: 'v' }, 'via=' + text(e.via)))
              if (e.code) parts.push(h('span', { key: 'c' }, 'code=' + text(e.code)))
              if (Number.isFinite(e.indexed)) parts.push(h('span', { key: 'i' }, 'indexed=' + e.indexed))
              if (Number.isFinite(e.blocked)) parts.push(h('span', { key: 'b' }, 'blocked=' + e.blocked))
              if (Number.isFinite(e.warned)) parts.push(h('span', { key: 'w' }, 'warned=' + e.warned))
              if (Number.isFinite(e.ms)) parts.push(h('span', { key: 'm' }, e.ms + 'ms'))
              return h('div', { key: i, style: Object.assign({}, S.listRow, { alignItems: 'flex-start' }) },
                h('span', { style: { color: T.dim, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } }, formatTime(e.ts)),
                h('strong', { style: { fontWeight: 500 } }, text(e.event) || 'event'),
                h('span', { style: { color: T.text2, flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere', display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: '6px', rowGap: '2px' } }, parts.length ? parts : L('（无附加字段）', '(no extra fields)')))
            })))
        }
        children.push(h(Section, { key: 'audit', title: L('最近审计', 'Recent audit'), subtitle: L('最近 ' + auditRecent.length + ' 条（审计文件：' + text(depsAuditPath(d)) + '）', 'Last ' + auditRecent.length + ' events') }, auditChildren))

        // 反馈统计
        const fbChildren = []
        if (!fbAvailable) {
          fbChildren.push(h('p', { key: 'fb-empty', style: S.empty }, L('暂无反馈数据；调用 skill_feedback(helpful=true/false) 后这里会显示统计与排序 boost。', 'No feedback yet. Call skill_feedback(helpful=true/false) to populate stats and ranking boosts.')))
        } else {
          fbChildren.push(h('div', { key: 'fb-stats', style: S.grid },
            h(StatCard, { label: L('有助', 'Helpful'), value: String(num(feedback.helpful, 0)), tone: 'ok', sub: L('占 ' + formatPercent(num(feedback.helpful, 0) / Math.max(1, fbTotal)), formatPercent(num(feedback.helpful, 0) / Math.max(1, fbTotal)) + ' of total') }),
            h(StatCard, { label: L('无助', 'Not helpful'), value: String(num(feedback.notHelpful, 0)), sub: L('负反馈只轻微降权，不会删除候选', 'Negative feedback lowers rank slightly, never removes candidates') }),
            h(StatCard, { label: L('好评率', 'Helpful rate'), value: fbRate, sub: L('总计 ' + fbTotal + ' 条', fbTotal + ' responses') }),
            h(StatCard, { label: L('有 boost 的技能', 'Boosted skills'), value: String(num(feedback.boostedSkills, 0)), sub: feedback.updatedAt ? L('更新于 ', 'Updated ') + formatTime(feedback.updatedAt) : '' })))
          const fbSkills = list(feedback.skills).filter((s) => s && typeof s === 'object')
          if (fbSkills.length) {
            fbChildren.push(h('div', { key: 'fb-skills', style: S.col },
              h('span', { style: S.dim }, L('按技能（前 ' + Math.min(fbSkills.length, 8) + ' 个）', 'By skill (top ' + Math.min(fbSkills.length, 8) + ')')),
              ...fbSkills.slice(0, 8).map((s, i) => h('div', { key: i, style: S.listRow },
                h('code', { style: S.code }, text(s.skill, 128) || L('（未知）', '(unknown)')),
                h('span', { style: { color: T.text2 } }, L('有助 ' + num(s.helpful) + ' · 无助 ' + num(s.notHelpful) + ' · 好评率 ' + formatPercent(s.helpfulRate), 'helpful ' + num(s.helpful) + ' · not helpful ' + num(s.notHelpful) + ' · ' + formatPercent(s.helpfulRate))),
                h('span', { style: { color: num(s.boost) >= 0 ? T.ok : T.warn, fontVariantNumeric: 'tabular-nums' } }, 'boost ' + (num(s.boost) >= 0 ? '+' : '') + num(s.boost).toFixed(3))))))
          }
          const fbRecent = list(feedback.recent).filter((r) => r && typeof r === 'object')
          if (fbRecent.length) {
            fbChildren.push(h('div', { key: 'fb-recent', style: S.col },
              h('span', { style: S.dim }, L('最近反馈', 'Recent feedback')),
              ...fbRecent.slice(0, 5).map((r, i) => h('div', { key: i, style: S.listRow },
                h(Pill, { tone: r.helpful === true ? 'ok' : 'warn' }, r.helpful === true ? L('有助', 'helpful') : L('无助', 'not helpful')),
                h('code', { style: S.code }, text(r.skill, 128)),
                r.reason ? h('span', { style: { color: T.text2 } }, text(r.reason)) : null,
                h('span', { style: { color: T.dim } }, formatTime(r.ts))))))
          }
        }
        children.push(h(Section, { key: 'feedback', title: L('反馈统计', 'Feedback'), subtitle: L('skill_feedback 的本地统计与温和排序 boost', 'Local skill_feedback stats and bounded ranking boosts') }, fbChildren))

        // 运行态
        const sweep = guard.lastSweep && typeof guard.lastSweep === 'object' ? guard.lastSweep : null
        const wd = runtime.watchdog && typeof runtime.watchdog === 'object' ? runtime.watchdog : null
        const st = runtime.stats && typeof runtime.stats === 'object' ? runtime.stats : null
        const rtChildren = []
        rtChildren.push(h('div', { key: 'rt-row', style: S.row },
          h(Pill, { tone: guard.enabled === false ? 'warn' : 'ok' }, guard.enabled === false ? L('安全守卫：关闭', 'Guard: off') : L('安全守卫：启用', 'Guard: on')),
          sweep ? h('span', { style: { fontSize: '12px', color: T.text2 } }, L('上次扫描 ' + formatTime(sweep.at) + ' · scanned=' + num(sweep.scanned) + ' allow=' + num(sweep.allow) + ' warn=' + num(sweep.warn) + ' block=' + num(sweep.blocked), 'Last sweep ' + formatTime(sweep.at) + ' · scanned=' + num(sweep.scanned) + ' allow=' + num(sweep.allow) + ' warn=' + num(sweep.warn) + ' block=' + num(sweep.blocked))) : h('span', { style: { fontSize: '12px', color: T.text2 } }, L('本进程尚未执行全量扫描', 'No full sweep in this process yet')),
          wd ? h('span', { style: { fontSize: '12px', color: T.text2 } }, L('Watchdog：', 'Watchdog: ') + (wd.running ? L('运行中', 'running') : L('未运行', 'stopped')) + ' · drift=' + num(wd.driftCount) + ' rebuilds=' + num(wd.rebuildCount) + ' failures=' + num(wd.rebuildFailures) + (wd.degraded ? ' · DEGRADED' : '')) : h('span', { style: { fontSize: '12px', color: T.text2 } }, L('Watchdog：未启用或未初始化', 'Watchdog: off or not initialized')),
          st ? h('span', { style: { fontSize: '12px', color: T.text2 } }, L('本进程：route=' + num(st.byKind && st.byKind.route) + ' rebuild=' + num(st.byKind && st.byKind.rebuild) + ' load=' + num(st.byKind && st.byKind.load) + ' errors=' + num(st.errors), 'Process: route=' + num(st.byKind && st.byKind.route) + ' rebuild=' + num(st.byKind && st.byKind.rebuild) + ' load=' + num(st.byKind && st.byKind.load) + ' errors=' + num(st.errors))) : null))
        rtChildren.push(h('p', { key: 'home', style: S.dim },
          L('home：', 'home: '), h('code', { style: S.code }, text(d.home) || '—'),
          ' · ' + L('生成于 ', 'generated ') + formatTime(d.generatedAt),
          ' · ' + L('数据来自宿主只读接口 ', 'read from host API ') + h('code', { style: S.code }, API_HEALTH)))
        children.push(h(Section, { key: 'runtime', title: L('运行状态', 'Runtime'), subtitle: L('安全守卫、上次扫描、Watchdog 与进程内统计', 'Guard, last sweep, watchdog and in-process stats') }, rtChildren))

        return h('div', { style: S.root }, children)
      }
      // 审计文件路径只是提示文本；宿主可在返回体里加 auditFile 字段（当前不强制）。
      function depsAuditPath(d) { return d && typeof d.audit === 'object' && d.audit && typeof d.audit.file === 'string' ? text(d.audit.file) : '~/.dsh/skill-router/audit.jsonl' }

      const inject = ['slots']

      function apply(ctx) {
        if (!ctx || typeof ctx !== 'object') return
        try {
          const slots = ctx.slots
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          const effect = typeof ctx.effect === 'function' ? ctx.effect.bind(ctx) : (fn) => fn()
          effect(
            () => slots.inject(SLOT, () => slots.register({
              name: SLOT,
              id: SLOT_ID,
              order: SLOT_ORDER,
              label: L('技能路由', 'Skill Router'),
            }, SkillRouterPanel)),
            NS + ': settings section')
        } catch (error) {
          // 抛错会让整个 slot 条目空白；这里兜底只记警告。
          try { console.warn('[' + NS + '] failed to register settings section:', error) } catch { /* ignore */ }
        }
      }

      exports.apply = apply
      exports.inject = inject
      exports.__internals = {
        NS, SLOT, SLOT_ID, SLOT_ORDER, API_HEALTH, API_RELEASE, MAX_REASON,
        SkillRouterPanel, inject, apply, formatPercent, formatTime, shortCommit, summarizeDrift,
        requestHealth, requestRelease, friendlyError,
      }
      return module.exports
    },
  }

  if (typeof window !== 'undefined' && window !== null && window.__ModuleLoader__ !== undefined && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load(definition)
  }
  if (typeof globalThis !== 'undefined') globalThis.__DSH_SKILL_ROUTER_CLIENT__ = definition
})()
