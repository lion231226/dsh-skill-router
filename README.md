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

This plugin closes both gaps. Since **0.3.0** it does not wait for the model to remember that an index exists: every new user task is routed against archived skills and the top candidates are injected as a compact routing card. Since **0.4.0** it is a guarded supply chain: pre-load SKILL.md SHA-256 + whole-directory fingerprint + quarantine checks, static security scanning, a self-healing Watchdog, project/custom sources, generalized clarification and a repeatable evaluation suite.

## What it does

| Tool (11) | Behaviour |
|---|---|
| `search_skills(query, limit?)` | Searches an index of archived skills. Results carry the upstream source when known (`owner/repo#ref @sha`). Bilingual concept expansion + BM25F over name, description, headings and a body excerpt: vague Chinese asks such as `代码太绕想重构` or `grill me on my plan` reach the right engineering skills, and `幻灯片` still finds `html-ppt`. |
| `load_skill(name, max_chars?)` | Reads a skill body **by name, ignoring the invocation policy**; since 0.4.0 the guard runs first: quarantine (store or index flag) refuses, SKILL.md SHA-256 and directory fingerprint (sibling files' path+size+mtime) must match the index, path-like names are rejected. Header reports trust, hash and safety guidance. Unindexed active local skills still get quarantine + static scan checks. |
| `rebuild_skill_index(include_catalog?)` | Rescans user-level sources (including extra roots from `sources.json`) into schemaVersion 3: `sha256/dirSha256/dirFileCount/mtimeMs/size`; statically scans skills and auto-quarantines `block` verdicts (kept in the index with `quarantined:true`, excluded from search/route/load so the Watchdog does not loop); overlays authoritative attributions from `upstreams.json` (disabled upstreams suppress stale sidecar attribution too); writes atomically. |
| `archive_skills(names, reason?)` | Adds `disable-model-invocation: true` to the frontmatter and writes a ledger entry. Idempotent. |
| `restore_skills(names)` | Removes that line again — **but only if the file still matches the hash recorded at archive time**. If you edited the skill afterwards, it refuses instead of overwriting. |
| `promote_skill(name, project_root?)` | Copies a skill into `<project>/.dsh/skills/<name>`, where it is announced **only inside that project**. Refuses if the target exists, or above 2000 files / 50 MB. |
| `demote_skill(name, project_root?)` | Removes that copy again. It only deletes a directory the ledger says this plugin created. |
| `route_preview(task, limit?)` | Read-only dry run: candidates, scores, matched concepts, clarification and full card preview; injects nothing and changes no stats/audit. |
| `skill_doctor()` | Read-only health report: index counts (including quarantined), disk-vs-index drift (missing/stale/unindexed), quarantine, last sweep, Watchdog snapshot, process stats/latencies, recent audit events. |
| `skill_sources()` | Read-only source report: active user/project roots with counts, `sources.json` state, upstream repos with pinned commits/renames/disabled flags. |
| `release_quarantine(name, reason?)` | After a maintainer reviews/fixes a quarantined skill, explicitly releases it and rebuilds (re-scans: still-malicious content is quarantined again; fixed content becomes searchable/loadable); audited. Not an “ignore warnings” switch. |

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
- **Static scanning is not proof of safety**: only high-confidence combinations/strong signatures are blocked; encoded/encrypted/remote-fragmented payloads and defense-example disguise may bypass. Scripts only warn and are not auto-run. `scanToolCall` is implemented but **not yet wired into every tool execution**, so do not treat unreviewed third-party skills as sandboxed.
- **No network.** Nothing is fetched, no telemetry, no credential access; audits/stats stay local under `~/.dsh/skill-router/`.

## Tests

```sh
npm test
```

155 assertions across eleven files: wiring (7), guard adversarial + real-corpus calibration (36), store/audit/stats (18), watchdog (9), sources (16), routing (12), tools/ledger/index (14), search (12), eval thresholds (16), end-to-end integration (9), M1–M7 security/performance regressions (6). `npm run eval` passes. Except for read-only calibration against the real local skills and read-only evaluation against the real local index, all tests use temp directories/fixtures and never write the real skill roots, index, ledger or quarantine. Clean CI without a local index needs a synthetic fixture for eval (known follow-up R5).

## Compatibility

- Host: `dsh >= 0.2.0-rc.1`. Host-only plugin — no browser UI, no client bundle.
- Reads `~/.dsh/skills-INDEX.json`; falls back to `~/.dsh/skills-INDEX.md`.
- Index schemaVersion 3 adds `sha256/dirSha256/dirFileCount/mtimeMs/size/quarantined`; rebuild once after upgrading from 0.3.x or earlier 0.4 snapshots (load_skill fails closed on missing hashes/directory fingerprint; Watchdog upgrades sha-but-no-dirSha indexes automatically).
- `@deepseek-ai/dsh-tools` is imported at runtime but deliberately **not** declared as a dependency: declaring it would let pnpm hoist a second copy into the profile, and a stale copy shadowing the host's own is the classic way a DSH plugin breaks an entire profile. The host provides it.

## License

MIT
