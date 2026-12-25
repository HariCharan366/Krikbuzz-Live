# Krikbuzz Live — Deployment & Progress Log

## Operational Rules
- **Live host:** `https://krikbuzz-live-yaj1.onrender.com`
- **Database safety:** Never manually connect to or modify the live production database/schema. Local development uses `DB_SCHEMA=krikbuzz_dev`, and all automated tests run strictly in the isolated test schema (`TEST_DB_SCHEMA=krikbuzz_test`) enforced by `src/db/testGuard.ts`.
- **Deployment rule:** Do not alter Render dashboard settings; deploy exclusively by pushing to `main` after typecheck, build, and tests pass.

---

## Phase & Audit Status

### Phases 1–6 (Foundation through M7 Polish — `VERIFIED`)
- Deployed & verified live endpoints through Phase 6 (`742a6de` → `b58d473`): `/api/health`, `/api/health/db`, `/ws?matchId=demo`, `/api/matches`, `/api/matches/demo/leaderboard`, `/api/matches/demo/chat`.
- Verified 10-minute local WS soak (`krikbuzz_dev`: `617 s`, `245` balls, `cycles [1, 2]`, `0` gaps, `0` crashes) and 50-client WS loadtest.

### Phase 7 — Stretch Goals (`VERIFIED` locally + live Render `3c2278f`)
- **G2 Innings Summary (`VERIFIED`):** `src/ai/summary.ts` + `GET /api/matches/:id/summary` (`200 OK` live on `3c2278f` + `tests/summary.test.ts` `4/4`).
- **G1 Redis Pub/Sub (`VERIFIED` locally / Cloud Redis `UNVERIFIED`):** `src/ws/pubsub.ts` + `tests/redis.pubsub.test.ts` (`2/2` across 2 local instances + RESP2 broker).
- **Bonus PWA, Wicket Alerts & Voice Ask (`VERIFIED` build/deploy / Device Prompts `UNVERIFIED`):** `web/public/sw.js` & `manifest.webmanifest` returned `200 OK` on Render `3c2278f`; real phone permissions & closed-tab VAPID push remain `UNVERIFIED`.

---

### Part 1: Skeptical Grader Audit ([AUDIT.md](AUDIT.md) — `VERIFIED`)
- Re-ran all suites plus wrote adversarial break-tests (`tests/audit.scoring.property.test.ts`, `tests/audit.security-and-races.test.ts`, 20-client concurrent WS reconnect in `tests/ws.reconnect.test.ts`, 50-client loadtest, Chrome Lighthouse `13.9.1`).
- **Caught & fixed 3 baseline defects cleanly in individual commits:**
  1. `519b027` — Fixed Latin abuse obfuscation gaps (`"fuckkkk"`, `"f u c k you"`) and Gemini fallback JSON `maxOutputTokens` floor.
  2. `1f7cfea` — Disabled `X-Powered-By`, added `nosniff`/`DENY`/`Referrer-Policy`/`Permissions-Policy`, allowlist CORS, and `413` handling for >100 KB bodies (previously `500`).
  3. `e1dd3ac` — Upgraded secondary dark-UI muted/placeholder contrast from `slate-500` to `slate-400` and added 20-client concurrent mid-match reconnect test.
- Recorded full scorecard in [AUDIT.md](AUDIT.md) (`fb4aae0`).

---

### Part 2: Next-Level Upgrades (`VERIFIED` locally; push to `main` next)
- **Match Centre Polish (`25778af`, `a6d8c1e`, `094bf7c`):**
  - Derived `fallOfWickets`, `partnerships`, and `shotZones` purely from stored balls (`src/engine/scoring.ts`).
  - Added `ScorecardPanel` (Innings 1/2 toggle, SVG over-by-over comparison chart with wicket dots, wagon-wheel zone chart + table, full batting/bowling scorecards, FoW, partnerships), last-6-balls strip, `prefers-reduced-motion` boundary/wicket animations, and Dark/Light theme switcher.
- **Smarter AI & Insights (`25778af`, `tests/insights.test.ts` `3/3`):**
  - Added `src/engine/insights.ts` (`logistic-t20-v1` win-probability formula, CRR, RRR, projected total, last-3-overs momentum, grounded `KeyMoments` feed) + `GET /api/matches/:id/insights` + `MatchInsightsPanel`.
- **Fan Engagement (`4aaf6f6`, `tests/engagement.test.ts` `2/2`):**
  - Added leaderboard `accuracyPct`, consecutive hit `currentStreak`, `fanOfTheOver` badge, rate-limited per-ball emoji reactions (`ball_reactions` table + `/api/matches/:id/reactions` + WS `type: "reaction"`), and reconnect Catch-Up summary banner.
- **Reliability (`7c96eb9`, `tests/reliability.test.ts` `5/5`):**
  - Added secret-scrubbing structured JSON logger (`src/lib/logger.ts`), admin-only `GET /api/metrics` (`401`/`403`/`200`, verified live returning `wsConnections`, `broadcastLatencyMs`, `llmQueueDepth`, `loadShed`), live-feed-protecting load shedder (`src/middleware/loadShed.ts`), `withDbRetry()` startup backoff, and explicit idempotent double-migration test.
- **Developer Experience (`6921d70`, `tests/dx.test.ts` `3/3`):**
  - Added `npm run demo` (`scripts/demo.ts` verified with `DEMO_DRY_RUN=1` on `krikbuzz_dev`), complete OpenAPI 3.0.3 spec (`openapi.yaml`), and `.github/workflows/ci.yml`.
- **Fresh Verification Results (after Part 2 UI & Part 3 Security/Reliability Hardening):**
  - `npm run typecheck && npm run build && npm test` (strictly isolated on `krikbuzz_test`): **`20/20` test files passed, `84/84` tests passed**, `0` failures, `0` skipped.
  - **50-Client Simultaneous WS Test (Vitest integration):** `50/50` clients connected, 5 rapid deliveries received strictly in order `[1..5]` within `< 1 s`, plus server restart `seq` continuity recovery verified (`tests/ws.reconnect.test.ts`).
  - **Security & Moderation Fixes:** Removed exposed `README.md` passwords (`59ac0a4` remediation — credential rotation on Render documented in `README.md` & `TOMORROW.md` and requires manual operator action), switched AI chat moderation to **fail-closed** (`503 Retry-After` when LLM offline/timed out; `422` blocklist preserved), added WS `Origin` validation (`403`), `:id` param validation (`400`), `replay_gap` detection (server + REST + client), durable retention default (`DEMO_RETENTION_HOURS=0`), and distributed Redis rate limiting + disconnect resilience (`tests/redis.pubsub.test.ts`).
  - **Deployment Guard:** Kept changes local / uncommitted-to-deploy until user approves pushing to `main` (which triggers automatic Render redeploy).
  - **Chrome Headless Lighthouse (`13.9.1`, Mobile `360x800` after UI Redesign):** `Accessibility 100`, `Best Practices 100`, `SEO 91` (`0` audit failures).
  - **Chrome Headless E2E & Exact `360 px` Width Audit (`http://127.0.0.1:3098`):** Home Broadcast Dashboard, Login/Signup, all 7 Match Centre tabs (`Overview`, `Scorecard`, `Commentary`, `Predictions`, `Leaderboard`, `Fan Chat`, `Ask AI`), Dark/Light themes, mobile bottom nav (`display !== 'none'`), live WebSocket score ticks (`89 -> 90`), Predictions, Leaderboard rank, Chat `422`/`503` moderation, and Ask AI verified with `scrollWidth === 360`, `0` console errors, `0` uncaught exceptions.

---

### Final Stabilization Pass (Ask Consistency, AI Failover, Rate-Limit Boundary & Safe Cleanup — `VERIFIED` locally; push & production cleanup require approval)
- **Issue 1 — Ask AI Score Consistency (`VERIFIED`):** Wrapped `loadCurrentCycleScoreboard` (`src/engine/simulator.ts`) in `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, stripped unrequested LLM `innings` overrides in `src/ai/ask.ts`, resolved numeric stat routes with `deterministicStats: true` and `Cache-Control: no-store` (`src/routes/ask.ts`, `src/routes/matches.ts`), and added `AbortController` + request-sequence cancellation in `web/src/components/AskPanel.tsx` / `web/src/lib/api.ts`. Regression tests in `tests/ask.test.ts` (`4/4`) and `tests/ask.regression.test.ts` (`1/1`) verify `53/2 (5.3)` vs `184/6 (17.2)` isolation, top scorer, highest wicket taker, CRR, previous over, current/completed innings, injection refusal, cycle advance, and simulator restart.
- **Issue 2 — Reversible Smoke-Test Data Cleanup (`VERIFIED` locally + read-only `"public"` `--dry-run`):** Created `scripts/cleanup-smoke-data.ts` (`--dry-run`, `--apply`, `--restore`) matching explicitly by synthetic email (`smoke-fan@krikbuzz.live`), never by display name alone, refusing production `"public"` writes unless both `--confirm-production` and `ALLOW_PROD_CLEANUP=1` are set, and writing a pre-delete backup under gitignored `tmp/`. Tested end-to-end on `krikbuzz_test` (`tests/cleanup.test.ts` `2/2`) and executed `--dry-run` read-only against `"public"` (identifying `1` smoke user `id=9`, `3` chat rows `13,14,15`, `1` prediction `id=2`, `1` leaderboard entry, preserving all `6` genuine users and `14` genuine messages). **Actual deletion on `"public"` NOT executed** (`UNVERIFIED` until manual run).
- **Issue 3 & Rate-Limit Boundary (`VERIFIED`):** Unified shared RPM/RPD (`60s` / `15m`) provider cooldowns across `ProviderRunner` and `completeModeration` in `src/ai/llm.ts`, expanded key/Bearer secret redaction in `sanitizeProviderError`, skipped non-retryable 400/401/403/404 retries, prevented dangling timeout timers, added injected mock client options + `tests/llm.fallback.test.ts` (`4/4`), and removed the modulo epoch-boundary burst bug from distributed Redis rate limiting (`src/middleware/rateLimit.ts`).
- **Full Verification Run (`2026-12-25`):** `npm run typecheck`, `tsc --ignoreConfig ... scripts/cleanup-smoke-data.ts`, `npm run build`, and `npm test` all passed with **23/23 test files passed, 92/92 tests passed, 0 failures, 0 skipped**. Read-only Render live checks on `https://krikbuzz-live-yaj1.onrender.com` (`/api/health`, `/api/health/db`, `verify:live`, `/ws` live ball stream, security headers) returned green on the currently deployed build (`59ac0a4`). Local commits remain unpushed (`git push` intentionally withheld per user instruction).
