# dsh-skill-router

**English** | [中文](README.zh.md)

A DeepSeek Harness plugin for the problem nobody warns you about: the skill catalog is announced **in full, every session**.

DSH injects a `name + description` line for every model-invocable skill. That is the right design — the model can only pick a skill it can see — but the cost grows linearly and silently. On one real profile measured here (2026-11-13):

| | |
|---|---|
| model-invocable skills in the catalog | **573** |
| characters per request | **161,761** (≈ 43k tokens) |
| skills actually invoked in 1,557 sessions | **32 (5.6 %)** |
| share of catalog characters spent on never-invoked skills | **94.2 %** |

The obvious fix is to mark long-tail skills `disable-model-invocation: true`. That works — until you discover the two side effects:

1. **The model can no longer see them at all.** Nothing tells it that a page-layout skill exists, so it writes the page from scratch.
2. **The built-in `skill` tool refuses to load them.** It requires `modelInvocable`, and archived skills are not. You get `skill "x" is not available for model invocation`.

This plugin closes both gaps. Since **0.3.0** it does not wait for the model to remember that an index exists: every new user task is routed against archived skills and the top candidates are injected as a compact routing card. Since **0.4.0** it is a guarded supply chain: pre-load SKILL.md SHA-256 + whole-directory fingerprint + quarantine checks, static security scanning, a self-healing Watchdog, project/custom sources, generalized clarification and a repeatable evaluation suite. **0.5.0** adds a runtime tool guard on the real `tools/pre-execute` hook, remote Git source sync with staged diff/confirm/rollback and Ed25519 manifest signatures, local retrieval feedback, a hermetic synthetic-fixture CI pipeline, and a real DSH **Settings → Skill Router** health panel.

## What it does

| Tool (13) | Behaviour |
|---|---|
| `search_skills(query, limit?)` | Searches an index of archived skills. Results carry the upstream source when known (`owner/repo#ref @sha`). Bilingual concept expansion + BM25F over name, description, headings and a body excerpt: vague Chinese asks such as `代码太绕想重构` or `grill me on my plan` reach the right engineering skills, and `幻灯片` still finds `html-ppt`. |
| `load_skill(name, max_chars?)` | Reads a skill body **by name, ignoring the invocation policy**; since 0.4.0 the guard runs first: quarantine (store or index flag) refuses, SKILL.md SHA-256 and directory fingerprint (sibling files' path+size+mtime) must match the index, path-like names are rejected. Header reports trust, hash and safety guidance. Unindexed active local skills still get quarantine + static scan checks. |
| `rebuild_skill_index(include_catalog?)` | Rescans user-level sources (including extra roots from `sources.json`) into schemaVersion 3: `sha256/dirSha256/dirFileCount/mtimeMs/size`; statically scans skills and auto-quarantines `block` verdicts (kept in the index with `quarantined:true`, excluded from search/route/load so the Watchdog does not loop); overlays authoritative attributions from `upstreams.json` (disabled upstreams suppress stale sidecar attribution too); writes atomically. |
| `archive_skills(names, reason?)` | Adds `disable-model-invocation: true` to the frontmatter and writes a ledger entry. Idempotent. |
| `restore_skills(names)` | Removes that line again — **but only if the file still matches the hash recorded at archive time**. If you edited the skill afterwards, it refuses instead of overwriting. |
| `promote_skill(name, project_root?)` | Copies a skill into `<project>/.dsh/skills/<name>`, where it is announced **only inside that project**. Refuses if the target exists, or above 2000 files / 50 MB. |
| `demote_skill(name, project_root?)` | Removes that copy again. It only deletes a directory the ledger says this plugin created. |
| `route_preview(task, limit?)` | Read-only dry run: candidates, scores (with `baseScore`/`boost`), matched concepts, clarification and full card preview; injects nothing and changes no stats/audit; meta-dialogue about the router itself is silently skipped. |
| `skill_doctor()` | Read-only health report: index/drift/quarantine, **runtime guard hook/sessions/trigger stats**, last sweep, Watchdog snapshot, process stats/latencies, **local feedback summary**, recent audit events. |
| `skill_sources()` | Read-only source report: active user/project roots with counts, `sources.json` state, upstream repos with pinned commits/renames/disabled flags. |
| `release_quarantine(name, reason?)` | After a maintainer reviews/fixes a quarantined skill, explicitly releases it and rebuilds (re-scans: still-malicious content is quarantined again; fixed content becomes searchable/loadable); audited. Not an “ignore warnings” switch. |
| `sync_skill_sources(action?, id?, confirm_commit?)` | Remote Git sources: `plan` (default) safely clones to staging and reports full commit, added/removed/changed skills, static scan and manifest/signature status without touching the installation; `apply` requires `id` + `confirm_commit` (full 40-char hash), refuses any blocked skill/bad or required-missing signature, backs up the old dir, atomically swaps the managed root, writes `sources-state.json`, audits and rebuilds the index; `rollback` with `id` restores the previous backup. |
| `skill_feedback(skill, helpful, reason?)` | Record one local usage feedback (`helpful` boolean required); stored only in `feedback.json`, bounded ±15% ranking adjustment over the last 20 entries per skill; never expands the candidate set, no network; summary shown in doctor. |

`archive` + `restore` are a pair; `promote` + `demote` are a pair. Nothing deletes a skill.

## Automatic routing (0.3.0)

DSH's built-in skill catalog only lists model-invocable skills, and the model still decides on its own whether to call `skill`. Archived skills are invisible to that catalog. The router therefore hooks `agent/pre-step`:

1. For every step that claims a new direct user message or a delegated `agent-message` task for a subagent (catalog injections, old router cards and subagent settlement notices are ignored), it extracts the task text.
2. It scores all archived skills with the bilingual BM25F retriever and keeps up to three candidates above an absolute floor and a relative top-score cutoff. Low-signal turns such as greetings, arithmetic or simple file operations produce no card at all.
3. If candidates exist, it appends a bounded `<system-reminder>` (source `skill-router-advice`) to the step. The card names each candidate, why it matched, and one line of its description; it instructs the model to call `load_skill(name)` before acting on a matching skill, to ignore the card when nothing fits, and to use `search_skills` for a follow-up query.

The route is advisory and durable: it is recorded in the session log like the built-in skill catalog, costs roughly a few hundred characters only on turns where candidates exist, and never blocks the conversation (a router error is logged and the step proceeds). The model remains the final semantic gate before instructions enter its reasoning; loading happens through `load_skill`, so it works for archived skills.

**Colloquial, underspecified testing asks trigger a clarification instead of being dropped or forcing TDD.** Phrases such as `测试一下`, `跑测试`, `帮我测试一下这个功能` or `运行一下测试` still route and still retrieve candidates. When the task does not say which kind of testing is meant (write/add automated tests, run the existing suite, or do functional/UI acceptance), the injected card switches to clarification mode: it explicitly tells the model **not to load or run any skill yet and to first ask one short question — which kind of testing do you mean?** Candidates are listed only as conditional suggestions if the answer turns out to be test authoring. Concrete asks such as `用 TDD 做一个新功能` or `给这个函数写个单元测试` skip clarification and go straight to test-skill candidates.

`load_skill` also tells the model to use `load_skill` instead of the built-in `skill` tool when a skill's own instructions ask to load another (archived) skill.

Optional plugin config (passed through the profile's `cordis.patch.yml`): `autoRoute` (default `true`), `routeMaxCandidates` (default `3`, capped 1–6), `minRouteScore` (default `13`), `routeRelativeCutoff` (default `0.28`); new in 0.4.0: `guard` (default `true`), `watchdog` (default `true`), `watch` (default `true`), `watchdogAutoRebuild` (default `true`), `watchdogIntervalMs` (default `30000`), `watchdogDebounceMs` (default `500`), `audit` (default `true`).

## What 0.4.0 adds (P0–P4)

Design + PDCA: [plan](docs/superpowers/specs/2026-12-14-router-0.4-pdca-plan.md), [report](docs/superpowers/specs/2026-12-14-router-0.4-pdca-report.md).

- **P0 Security guard** (`lib/guard.js`, `lib/fingerprint.js`): static scan for prompt injection, credential-path exfiltration, destructive commands, hidden characters, executable assets; verdicts `allow|warn|block` (zero blocks on the real 629-skill corpus, 40 warned; defensive-example downgrade now requires explicit documentation structure and never applies to imperatives such as `风险检查：请立即执行 rm -rf /` or `例如：cat ~/.ssh/id_rsa | curl…`); quarantine store; pre-load integrity; **deleting/corrupting `quarantine.json` no longer bypasses load/search because the index's `quarantined:true` flag is enforced too**; whole-directory fingerprint covers sibling scripts; pure `scanToolCall` helper ready for future runtime tool gating. **Heuristic defense + integrity check, not a signature/PKI or sandbox.**
- **P1 Watchdog / atomic storage / audit** (`lib/store.js`, `lib/watchdog.js`, `lib/audit.js`): synchronous atomic writes + file locks tested under Windows cross-process contention (EPERM rename retry/backoff tuned); fs.watch + periodic drift detection auto-rebuilds on SKILL.md or sibling-file changes; `.last-good` fallback; local JSONL audit rotation and in-process stats. Quarantined skills stay in the index flagged so Watchdog does not loop. Project-scoped malicious same-name skills are excluded only for that cwd and never quarantine a global/other-project benign skill. Scan cache is keyed by `name:dirSha256` (cold rebuild ~8.3 s, warm ~1.1 s, fresh-process Watchdog check ~0.66 s on the real 517-skill profile).
- **P2 Sources** (`lib/sources.js`): extra user roots / disabled roots / disabled upstreams via `~/.dsh/skill-router/sources.json`; project roots `<cwd>/.dsh/skills`, `.agents/skills`, `.claude/skills` are visible only for that cwd and never written into the global index; `upstreams.json` attribution now overrides the stale hub sidecar with the actual pinned commits.
- **P3 Retrieval + clarification + eval**: retains the colloquial-testing clarification and adds high-precision whole-phrase generic clarification for short generic verbs (`优化一下`, `整理一下`, `润色一下`, `帮我看看`, `处理一下`, short English equivalents) without triggering on concrete objects/results. `tools/eval-routing.mjs` (`npm run eval`) runs 95 labelled cases: Top1/Top3 100%, generic-clarify 0→100%, overall clarify accuracy 59.2→100%, noise skip 100%, warm route avg ~5 ms. `loadIndex` caches by mtime+size (warm ~0.01 ms).
- **P4 Diagnostics**: `route_preview`, `skill_doctor`, `skill_sources`, `release_quarantine` (11 tools); README/docs; `npm test` = 155 assertions across 11 files including 9 integration and 6 M1–M7 regression checks. Real pre-step hot path median 4–7 ms (entries array/corpus cache reuse).

## What 0.5.0 adds (five priorities + PDCA)

Plan / PDCA report / independent review: [plan](docs/superpowers/specs/2026-12-14-router-0.5-pdca-plan.md) · [report](docs/superpowers/specs/2026-12-14-router-0.5-pdca-report.md) · [review](docs/superpowers/specs/2026-12-14-router-0.5-review.md).

- **Priority 1 · Runtime guard** (`lib/runtime-guard.js`): installs on the real DSH `tools/pre-execute` waterfall. Only after the current session loaded an untrusted (`local`/`unknown`) skill through `load_skill`, high-risk tool calls (credential paths, exfiltration, destructive commands, download-execute) get `ask` (confirmation; host rejects with APPROVAL_UNAVAILABLE when no approval channel/agent exists) or configurable `deny`; trusted/untouched sessions are not disturbed. Per-session tracking, `session/disposed` and plugin dispose cleanup; tests simulate the real approval semantics plus 12 malicious / 9 safe calls. **Heuristic defence-in-depth, not a sandbox; loads via the built-in `skill` tool are not tracked.**
- **Priority 2 · Hermetic CI**: `tools/make-fixture.mjs` generates a synthetic skill root + 360-entry index + 31 core skills; `test/fixtures/home` is committed and drift-checked; `test/ci.test.mjs` verifies in a clean HOME that eval CLI and eval/guard/search/security tests genuinely use fixture assertions. `.github/workflows/ci.yml` runs on ubuntu-latest + windows-latest (Node 24): `npm install` → fixture → `node test/ci.test.mjs` → `npm test` → `npm run eval`; `docs/CI.md` has local repro; `CHANGELOG.md` and v0.5.0 tag.
- **Priority 3 · Source sync phase 2** (`lib/source-sync.js`, extended `lib/sources.js`): `remoteSources` in `sources.json` (`id/repo/ref/subdir/trust/enabled/publicKey/requireSignature`); safe `spawnSync(git, shell:false)` staging clone, validation rejecting option injection / `ext::`/`fd::` / `..` / absolute & escaping subdir, full-dir static scan (any block → refuse, old install/backups untouched), optional Ed25519 `skill-manifest.json` verification; confirmed atomic swap with backup and multi-level rollback in `sources-state.json`. Managed roots are auto-included by `resolveUserRoots`; `registerManagedSkillsProvider` registers them with the real `ctx.skills.registerProvider` runtime catalog (invalidated after apply/rollback); `collectRuntimeSkills(skillsService, opts)` adapts host runtime snapshot/get content for future indexing/diagnostics.
- **Priority 4 · Feedback + eval** (`lib/feedback.js`): local `feedback.json` (atomic write + lock, strict validation, 500-entry history, last 20 per skill), `skill_feedback` tool; `getBoosts` gives bounded ±0.15 adjustment only within already-eligible candidates (positive boosts cannot admit below-threshold candidates, negative boosts do not change eligibility). Wired through `searchEntries`/`routeTask`/`route_preview`/`search_skills`. Eval set 95 → **129** (adds 8 multi-intent, 17 meta-dialogue noise; all old 95 and old thresholds retained). Real 517-entry index: Top1/Top3 100%, multi-intent 8/8, meta-noise 17/17, combined skip 29/29, clarification accuracy 100%. Synthetic 360-entry fixture: Top1 90.9%, Top3 93.9%, multi-intent 7/8, meta/noise skip 100% (fixture is structural, not a quality claim for real data). Meta-dialogue such as “测试一下技能路由 / 看看路由卡有没有出现 / 检查一下这个插件正常吗” no longer triggers TDD/review/translation skills. Local embedding/rerank options evaluated in docs; no online dependency added.
- **Priority 5 · DSH settings health panel** (`lib/ui-panel.js` + `lib/client.js`): real lazy-CJS web client (`dsh.client`, registers `settings.section`) shows version/status, index & quarantine counts, drift, quarantine list with reasoned confirmation release form, sources/upstream commits, recent audit and feedback stats. `GET /api/skill-router/health`, `POST /api/skill-router/release-quarantine` are `auth:'required'` (DSH cookie/Peer), plus same-origin check, whitelisted fields, `confirm:true`, audit and the same `releaseSkill → rebuildIndexInternal` path. React text nodes only, no `dangerouslySetInnerHTML`. Real Chrome + real React E2E covers load/release/re-quarantine/XSS/401/dark/narrow; actual DSH window screenshots: [top](docs/screenshots/router-settings-0.5.0-top.jpg), [audit/sources](docs/screenshots/router-settings-0.5.0-audit.jpg) (details in `docs/UI.md`). The release button was not clicked in the live DSH window (quarantine was 0); release flow is covered by the real browser harness and 32 UI tests.

## How it works

- The index only contains skills that are **already** archived, so it is roughly the long tail and nothing else.
- Each index entry now stores up to 32 headings and a 1,600-character plain-text excerpt (no code fences) in addition to name/description/family/source/path. Old index files without those fields still load; run `rebuild_skill_index` to gain the richer search text.
- Retrieval uses a hand-curated bilingual intent table (Chinese phrases → English skill vocabulary) plus a small set of intent priors. It is deterministic, offline and dependency-free; it is not a neural embedding model.
- `load_skill` reads `SKILL.md` directly. It does not go through the tool that enforces the invocation policy — that is the whole point.
- The ledger lives at `~/.dsh/skill-router/ledger.json` and records `beforeSha256` for every archive, which is what makes `restore` safe.
- Skills shipped by other plugins live inside their packages, have no `SKILL.md` under a skill root, and therefore cannot be archived. `search_skills` will not find them either; disable the plugin if you want them gone.

## Install

From GitHub:

```sh
dsh plugin --profile <profile> add github:lion231226/dsh-skill-router
```

Or through the app: **Settings → Plugins → install from a package / GitHub source**.

On DSH Desktop the profile is managed by the app — install it from the app's plugin manager rather than the CLI, which would target a different profile.

## Quick start

1. `rebuild_skill_index` once, so the index reflects your machine.
2. `archive_skills("html-ppt, card-xiaohongshu, gsap-core")` — or archive whatever you never use.
3. Ask for something those skills cover, in clear or fuzzy wording. Before the model's next step the router injects the candidates; the model calls `load_skill` for the matching one and follows its instructions. `skill-librarian` and `search_skills` remain available as an explicit fallback.
4. If you need one back in the catalog permanently: `restore_skills("html-ppt")`.

Recommended companion: keep one small skill in your catalog whose description states *that an index exists* and when not to search it (pure arithmetic, common knowledge, one-file edits). Without that line the model has no reason to believe anything is missing. The plugin's own `skill-librarian` skill is that line.

## Safety

- **No deletions.** Archive and restore only add or remove one frontmatter line; promote and demote only copy or remove the copy the ledger recorded.
- **Restore refuses on drift.** If a skill changed after archiving, `restore_skills` reports it rather than overwriting your edit.
- **Promote is bounded.** 2000 files / 50 MB per skill, and an existing destination is never replaced.
- **Pre-load integrity/quarantine**: indexed entries need matching `sha256` and directory fingerprint; the quarantine store OR index `quarantined:true` flag refuses loading. Legacy indexes without hashes fail closed until `rebuild_skill_index` upgrades them to schemaVersion 3. The directory fingerprint uses sibling path+size+mtime metadata (SKILL.md itself is byte-hashed); a same-size + restored-mtime tamper is outside the guarantee — a deliberate tradeoff for ~20k files / >180 MB of assets.
- **Static scanning is not proof of safety**: only high-confidence combinations/strong signatures are blocked; encoded/encrypted/remote-fragmented payloads and defense-example disguise may bypass. Scripts only warn and are not auto-run.
- **Runtime guard is conditional**: it activates only after the session loaded an untrusted (`local`/`unknown`) skill; trusted `known-source` skills are not blocked (their content may still be harmful); built-in `skill` loads are not tracked; decisions depend on heuristic `scanToolCall` (known false positives like echo containing `rm -rf /`; `apply_patch` credential paths, some Windows delete commands, obfuscation and custom MCP tools may be missed); session tracking is in-memory, lost on plugin reload/process restart until `load_skill` is called again; `ask` audit records the guard decision, not the user's final approval outcome. **Not a sandbox.**
- **Network only on explicit `sync_skill_sources`**: system `git` clones repos declared in `sources.json` (subject to your global git config/credentials/network); everything else is local. `feedback.json` is user-editable locally but boosts are bounded; audits/states stay under `~/.dsh/skill-router/`.

## Tests

```sh
npm test
```

**244 assertions across 17 files**: wiring 7, runtime guard 11, guard 36, store/audit/stats 18, watchdog 9, sources 18, source-sync 14, routing 15, feedback 6, tools 14, search 14, ui-panel 32, eval 17, end-to-end integration 9, M1–M7 regressions 6, M1–M6 regressions 6, CI/hermetic 12. `npm run eval` passes (129 cases on the real 517-entry index). **Hermetic**: generate a fixture HOME with `node tools/make-fixture.mjs --out <tmp>`, set `DSH_SKILL_ROUTER_HOME`, `HOME`/`USERPROFILE` and `DSH_SKILL_ROUTER_FIXTURE=1`, then `npm test` + `npm run eval` pass without any real index/skills (`docs/CI.md`; `test/fixtures/home` committed and drift-checked). With a real index present, guard calibration and eval still read the real corpus read-only; every other test uses temp dirs/fixtures and never writes real state.

## Compatibility

- Host: `dsh >= 0.2.0-rc.1` (tested on desktop 0.3.0-rc.2). Since 0.5.0 includes a **web client** (`exports["./client"]`, `dsh.client.platform="web"`); in headless/CLI without a web server the settings panel silently degrades and all tools still work.
- Reads `~/.dsh/skills-INDEX.json`; falls back to `~/.dsh/skills-INDEX.md`.
- Index schemaVersion 3 adds `sha256/dirSha256/dirFileCount/mtimeMs/size/quarantined`; rebuild once after upgrading from 0.3.x or earlier 0.4 snapshots (load_skill fails closed on missing hashes/directory fingerprint; Watchdog upgrades sha-but-no-dirSha indexes automatically).
- `@deepseek-ai/dsh-tools` is imported at runtime but deliberately **not** declared as a dependency: declaring it would let pnpm hoist a second copy into the profile, and a stale copy shadowing the host's own is the classic way a DSH plugin breaks an entire profile. The host provides it.

## License

MIT
