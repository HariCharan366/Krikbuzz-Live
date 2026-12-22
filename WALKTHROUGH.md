# Krikbuzz Live — 20-Minute Code Walkthrough Q&A (30 Questions)

Prepared for the 20-minute solo code walkthrough. Every answer uses plain English and points to exact file paths and line ranges in this repository.

---

### Architecture, Deployment & Database Safety

1. **How does one Render web service run Express 5 APIs, WebSockets, the simulator, and the React app together?**
   - [src/index.ts](src/index.ts#L46-L126) creates a single Node `http.Server` (`L62`), mounts the WebSocket hub via `attachWebSocketHub(server, { broadcastBus })` (`L63`), attaches the Express `app` (`L64-L70`), starts listening on `config.port` (`L100-L105`), starts the simulator leader (`L107`), and closes everything cleanly on `SIGTERM`/`SIGINT` (`L110-L125`). In [src/app.ts](src/app.ts#L116-L123), static assets in `web/dist` and the Express 5 `/{*splat}` SPA fallback serve the built Vite React frontend while `/api/*` unmatched routes return JSON `404` ([src/app.ts](src/app.ts#L111-L113)).

2. **Why does Krikbuzz Live connect via Supabase Supavisor Session Mode (`:5432`) instead of Direct (`:5432`) or Transaction Mode (`:6543`)?**
   - Render Free instances lack outbound IPv6 (which direct Supabase Postgres hosts require), while Supavisor Transaction Mode (`:6543`) swaps underlying Postgres sessions across transactions and breaks session advisory locks. [src/db/pool.ts](src/db/pool.ts#L24-L64) configures both `pg.Pool` (`max: 8`) and `createDedicatedClient()` against the IPv4 Session Pooler (`:5432`) with startup `options: "-c search_path=${safeSchema}"`.

3. **How do you guarantee tests and local development can never write to live production `"public"`?**
   - [src/db/testGuard.ts](src/db/testGuard.ts#L18-L112) (`assertValidSchemaName` and `resolveDatabaseTarget`) blocks `NODE_ENV=test` from booting without `TEST_DATABASE_URL`, forbids resolving to the same DB target + `"public"` schema as `DATABASE_URL`, and throws if `schema === "public"` outside `NODE_ENV=production`. Independently, [src/engine/simulator.ts](src/engine/simulator.ts#L191-L198) (`assertSafeSchema()`) refuses starting the simulator on `"public"` outside production, and [scripts/demo.ts](scripts/demo.ts#L27-L29) guards `npm run demo` onto `krikbuzz_dev`.

4. **How are missing secrets handled in production?**
   - [src/config.ts](src/config.ts#L36-L102) (`loadConfig()`) validates env vars using Zod and provides zero hardcoded defaults for `JWT_SECRET`, `SEED_ADMIN_PASSWORD`, or `SEED_FAN_PASSWORD`. When `NODE_ENV=production`, lines `42-57` throw at startup if `DATABASE_URL`, a ≥32-char `JWT_SECRET`, or ≥8-char seed passwords are missing.

5. **How do you ensure startup survives transient database blips?**
   - [src/db/pool.ts](src/db/pool.ts#L66-L85) defines `withDbRetry()`, which retries failed DB calls with exponential backoff plus random jitter. [src/index.ts](src/index.ts#L20-L38) wraps `runMigrations()` and idempotent seeding inside `withDbRetry()` before opening the HTTP listener.

6. **How do `/api/health` and `/api/health/db` differ, and why keep both?**
   - [src/routes/health.ts](src/routes/health.ts#L6-L18): `GET /api/health` (`L6-L8`) returns `200 {"status":"ok"}` immediately without querying Postgres so external 5-minute Render keep-alive monitors never flap on transient DB blips, while `GET /api/health/db` (`L10-L18`) runs `SELECT 1` and returns `503` if Postgres is unreachable.

---

### Auth, Roles & HTTP Security (M1, Item 9)

7. **How is signup prevented from creating admin users?**
   - [src/routes/auth.ts](src/routes/auth.ts#L11-L40): `signupSchema` (`L11-L15`) parses only `email`, `password`, and `name`, stripping any `role` in `req.body`, and line `32` (`INSERT INTO users ... VALUES ($1, $2, $3, 'fan')`) hardcodes `'fan'`.

8. **How do JWT authentication, role enforcement, and IP rate limiting work behind Render's proxy?**
   - [src/middleware/auth.ts](src/middleware/auth.ts#L38-L98) verifies HS256 JWTs (`requireAuth`) and enforces roles via `requireRole('admin')` (`401` if unauthenticated/expired/tampered, `403` if wrong role) on [src/routes/matches.ts](src/routes/matches.ts#L126-L137) (`/simulate`) and [src/routes/metrics.ts](src/routes/metrics.ts#L19-L41) (`/metrics`). [src/app.ts](src/app.ts#L35) enables `trust proxy` so `loginRateLimiter` ([src/middleware/rateLimit.ts](src/middleware/rateLimit.ts#L62-L68)) buckets real client `req.ip` addresses cleanly.

9. **What HTTP security hardening came out of the Part 1 audit?**
   - [src/app.ts](src/app.ts#L34-L80) disables `x-powered-by`, attaches `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, allowlist CORS (`CORS_ORIGIN` + same-host + production URL + dev localhost, withholding `Access-Control-Allow-Origin` from foreign origins), and limits JSON bodies to `100kb`. [src/middleware/error.ts](src/middleware/error.ts#L28-L45) maps oversized payloads (`entity.too.large`) to `413`, Zod/JSON errors to `400`, prediction locks/duplicates to `409`, and moderation blocks to `422`.

---

### Pure Scoring Engine, Simulator & Advisory Lock (M2)

10. **Why is the entire scoreboard derived in one pure function rather than stored as mutable counters?**
    - `deriveMatchScoreboard()` in [src/engine/scoring.ts](src/engine/scoring.ts#L445-L499) replays delivered balls ordered by `seq` and derives team runs, wickets, legal balls, `"MM.B"` overs, CRR, target, RRR, strike rotation, batters, bowlers, fall of wickets, partnerships, shot zones, and `openPrediction`. Derived state cannot drift across server restarts or retries and is reused verbatim by the React frontend via [web/src/lib/scoring.ts](web/src/lib/scoring.ts#L1-L3).

11. **How are wides, no-balls, byes, leg-byes, strike rotation, and innings endings handled?**
    - [src/engine/scoring.ts](src/engine/scoring.ts#L21-L111) (`isLegalDelivery`, `rotateStrikeAfterBall`) and `applyBallsToInnings()` ([src/engine/scoring.ts](src/engine/scoring.ts#L189-L384)):
      - Wides & no-balls are non-legal deliveries (`L21-L23`) that still count against bowler runs conceded (`L263-L265`); wides skip batter balls-faced (`L243-L245`) while no-balls count as batter balls-faced.
      - Byes & leg-byes are legal balls credited to team total (`L198`) and excluded from batter runs (`L246`) and bowler runs conceded (`L263`).
      - Strike swaps on odd runs (or `extrasRuns - 1` odd on wides), after wicket replacement, and on every completed 6-ball over (`L65-L111`, `L295-L315`).
      - An innings closes immediately at `10` wickets, `120` legal balls (`20.0` overs), or target reached (`L283-L286`, `L195`).

12. **How does the single-leader simulator hold its Postgres advisory lock safely and survive disconnects?**
    - `MatchSimulator` ([src/engine/simulator.ts](src/engine/simulator.ts#L155-L540)) opens one dedicated `pg.Client` outside the pool (`L278`, via `createDedicatedClient()`) and calls `tryAcquireMatchLock` ([src/db/advisoryLock.ts](src/db/advisoryLock.ts#L38-L47)). Because advisory locks are database-wide, `computeMatchAdvisoryLockKeys()` ([src/db/advisoryLock.ts](src/db/advisoryLock.ts#L26-L36)) hashes `(nodeEnv, schema)` and `matchId` into two `int4` keys so test/dev locks never collide with live. If the dedicated socket emits `error` or `end` (`L255-L299`), ticking stops immediately and retries every `3 s` (`L248-L253`).

13. **How do scheduled ticks and manual `/simulate` calls prevent duplicate `seq` numbers?**
    - Both the `2.5 s` interval (`L307-L313`) and `stepMatch()` ([src/engine/simulator.ts](src/engine/simulator.ts#L343-L370)) serialize onto `this.enqueue()` (`stepChain`, `L331-L335`) AND run `BEGIN ... SELECT ... FROM matches WHERE id = $1 FOR UPDATE ... COMMIT` inside `advanceBallsOnLeader()` (`L376-L526`), backed by `UNIQUE (match_id, seq)` in [src/db/schema.sql](src/db/schema.sql#L42).

14. **How do you stay within Supabase's free size limit without breaking `seq` or leaderboard points?**
    - `pruneDemoBallsOlderThan(6, 'demo')` ([src/engine/simulator.ts](src/engine/simulator.ts#L85-L97)) deletes `balls` older than 6 hours every 5 minutes. `nextSeq` uses `Math.max(match.last_seq, MAX(balls.seq)) + 1` ([src/engine/simulator.ts](src/engine/simulator.ts#L407-L414)), and `leaderboard_scores` ([src/db/schema.sql](src/db/schema.sql#L61-L69)) lives independently of `balls`.

---

### Realtime WebSockets, Replay & Catch-Up (M3, G1)

15. **How does `/ws` guarantee zero missed balls and zero duplicates during concurrent replay?**
    - In [src/ws/hub.ts](src/ws/hub.ts#L129-L295): on socket upgrade (`L142-L173`), `wss.on('connection')` inserts the client into the room **with `buffering = true`** (`L179-L189`) *before* querying Postgres. Live balls arriving mid-query are queued in `entry.buffer` (`L129-L133`). Once DB replay finishes, Node drains `entry.buffer` synchronously (`L275-L290`), dropping any frame with `seq <= lastSentSeq` (`L280`).

16. **Why does the UI avoid `?since=0`, and what happens on initial load vs reconnect?**
    - `buildWsUrl()` ([web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L23-L33)) appends `since` only when `lastSeq > 0`. When `since` is omitted on initial connect, [src/ws/hub.ts](src/ws/hub.ts#L218-L245) replays **only the current cycle**; when a client reconnects with `?since=<lastSeq>`, exponential backoff + jitter (`500 ms` base, max `15 s`, `0–400 ms` jitter at [web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L73-L75)) replays `seq > since`, and [web/src/pages/MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L195-L208) surfaces a Catch-Up banner summarizing missed runs, boundaries, and wickets.

17. **How are half-open sockets and slow consumers prevented from leaking RAM?**
    - `heartbeat` ([src/ws/hub.ts](src/ws/hub.ts#L297-L311)) runs every `25 s`, terminating unresponsive sockets that miss `pong`, and `safeSend()` ([src/ws/hub.ts](src/ws/hub.ts#L117-L127)) terminates any client whose `ws.bufferedAmount > 128 KB`.

18. **How does Phase 7 G1 (`REDIS_URL`) work across multiple instances without duplicating frames on the publisher?**
    - [src/ws/pubsub.ts](src/ws/pubsub.ts#L27-L117) returns `createLocalBroadcastBus()` when `REDIS_URL` is unset, or `createRedisBroadcastBus()` (`redis@6.4.0`, `RESP: 2`, `pubClient` + `.duplicate()` `subClient` on `krikbuzz:broadcast`) when configured. [src/ws/hub.ts](src/ws/hub.ts#L64-L98, L315-L348) assigns each instance a UUID `originId`, delivers locally right away, publishes to Redis, and ignores echoed messages whose `originId` matches its own.

---

### Predictions, Leaderboard & Reactions (M4, Fan Engagement)

19. **How is over locking guaranteed race-free when 20 requests or a ball-1 delivery race simultaneously?**
    - `placePrediction()` ([src/engine/predictions.ts](src/engine/predictions.ts#L86-L190)) acquires `SELECT ... FROM matches WHERE id = $1 FOR UPDATE` inside `BEGIN ... COMMIT` (serializing directly against `simulator.ts`), checks whether any ball exists in `(cycle, innings, over_num)` and whether `(innings, over)` matches `scoreboard.openPrediction`, returning `409 Conflict` if locked or on Postgres `23505` duplicate key.

20. **How do idempotent scoring, accuracy %, streaks, and "Fan of the Over" work?**
    - `settleCompletedOvers()` ([src/engine/predictions.ts](src/engine/predictions.ts#L198-L276)) runs `UPDATE predictions SET points = $2, settled_at = NOW() WHERE id = $1 AND settled_at IS NULL RETURNING ...` so re-running never double-awards points (`10` exact / `3` adjacent / `0` otherwise). `getMatchLeaderboard()` (`L278-L338`) computes `accuracyPct` and consecutive scoring `currentStreak`, while `getFanOfTheOver()` (`L340-L391`) spotlights the top predictor of the most recently settled over.

21. **How do rate-limited per-ball emoji reactions work?**
    - [src/routes/reactions.ts](src/routes/reactions.ts#L27-L153) authenticates fans (`401`), enforces `15` reactions per `10 s` (`429`), toggles rows in `ball_reactions` ([src/db/schema.sql](src/db/schema.sql#L93-L106)), and broadcasts `{ type: "reaction", seq, counts }` over `/ws`.

---

### Chat Moderation, Non-Blocking Commentary, Grounded Ask & Insights (M5, M6, G2)

22. **How does moderation handle Hindi/Telugu Latin abuse, obfuscations, XSS, and LLM outages?**
    - [src/ai/moderation.ts](src/ai/moderation.ts#L93-L220) runs `normalizeModerationText()` + `isBlocklistedText()` first (de-leetspeak, collapsing spaced letters like `"f u c k"` and stretched repetitions like `"fuckkkk"`, plus English/Hindi/Telugu Latin & script slurs), then calls Groq inside escaped `<untrusted_chat_message>` XML tags with an LRU cache, falling back cleanly to the blocklist if LLM keys are missing or down. [src/routes/chat.ts](src/routes/chat.ts#L15-L115) enforces `5 msgs / 10 s` (`429`) before moderation, and [web/src/components/ChatPanel.tsx](web/src/components/ChatPanel.tsx#L78) renders strictly as plain JSX text (`{m.text}`).

23. **How do you ensure AI commentary never delays a ball broadcast?**
    - [src/index.ts](src/index.ts#L73-L79) calls `wsHub.broadcastBall(ball)` *first* synchronously after DB commit, then launches `dispatchCommentaryForBall()` ([src/ai/commentary.ts](src/ai/commentary.ts#L232-L271)) floating-async, sending `type: "commentary"` keyed by `seq` later (reading 25-ball cached batches from `ai_commentary_cache` / `src/ai/seedCommentary.json` or `formatTemplateCommentary()` on miss/timeout).

24. **Why separate Gemini (`batch`) and Groq (`interactive`) in `src/ai/llm.ts`?**
    - [src/ai/llm.ts](src/ai/llm.ts#L128-L220) routes heavy 25-ball commentary batches to Gemini (`gemini-3.5-flash-lite`) while reserving Groq (`openai/gpt-oss-20b`) for low-latency Moderation and Ask (with cross-provider fallback, `1024+` token floor for reasoning models, RPM spacing, `429` 60 s cooldowns, and `getQueueDepth()` telemetry).

25. **How does Ask the Match guarantee zero invented stats against prompt injections or unanswerable questions?**
    - [src/ai/ask.ts](src/ai/ask.ts#L15-L479): the LLM can only output one of 8 typed intents (`askIntentSchema`, `L15-L32`)—never raw SQL. `executeTypedQuery()` (`L76-L290`) computes numbers from `deriveMatchScoreboard()`, `pickQueryDeterministically()` (`L292-L337`) takes over if the LLM fails, unanswerable questions return explicit refusals, and `verifyNumericGrounding()` (`L373-L381`) rejects any reply containing a number absent from `facts`.

26. **How do G2 Innings Summary (`src/ai/summary.ts`) and Match Situation Win Probability (`src/engine/insights.ts`) stay deterministic?**
    - `computeInningsSummaryFacts()` ([src/ai/summary.ts](src/ai/summary.ts#L120-L144)) extracts team total, top scorer, best bowler, and highest over purely from `deriveMatchScoreboard()`, checks optional LLM phrasing via `verifyNumericGrounding()` (`L226`), and exposes `GET /api/matches/:id/summary` ([src/routes/summary.ts](src/routes/summary.ts#L15-L32)). `computeMatchInsights()` ([src/engine/insights.ts](src/engine/insights.ts#L185-L251)) computes win probability using the documented `logistic-t20-v1` sigmoid over CRR/RRR, wickets, and balls remaining, plus code-extracted `KeyMoments` (`L20-L180`).

---

### Reliability, Frontend Polish & Developer Experience (M7, Part 2)

27. **How does live-feed-first load shedding protect streaming under high CPU load?**
    - `createLoadShedder()` ([src/middleware/loadShed.ts](src/middleware/loadShed.ts#L22-L68)) samples event-loop p95 delay via `monitorEventLoopDelay`. In [src/app.ts](src/app.ts#L96-L101), `protectLiveFeedMiddleware` is attached only to non-critical heavy routes (`/ask`, `/summary`, `POST /chat`, `POST /reactions`), returning `503 Retry-After: 2`, so `/api/health`, `/api/matches`, `/api/matches/:id/balls`, and `/ws` continue serving fans uninterrupted.

28. **What runtime metrics are exposed and how do you scrub secrets from logs?**
    - [src/routes/metrics.ts](src/routes/metrics.ts#L19-L41) exposes admin-only `GET /api/metrics` powered by [src/lib/metrics.ts](src/lib/metrics.ts#L33-L96) (live `wsConnections`, rolling `broadcastLatencyMs` percentiles, `llmQueueDepth`, `loadShed` status, memory, uptime). [src/lib/logger.ts](src/lib/logger.ts#L6-L65) strips sensitive keys (`password`, `secret`, `token`, `authorization`, `apiKey`, `databaseUrl`) before emitting JSON/dev logs.

29. **How does the frontend stay responsive at `360 px` and accessible across themes and reduced motion?**
    - [web/src/App.tsx](web/src/App.tsx#L21-L162) includes a skip link, online/offline status banner, and Dark/Light theme switcher backed by WCAG AA overrides and `@media (prefers-reduced-motion: reduce)` rules in [web/src/index.css](web/src/index.css#L12-L106). [web/src/pages/MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L533-L668) provides 7 wrapping tabs with arrow-key ARIA navigation, live `aria-live` [Scoreboard](web/src/components/Scoreboard.tsx#L1-L230), [ScorecardPanel](web/src/components/ScorecardPanel.tsx#L1-L412) SVG over/wagon charts, [MatchInsightsPanel](web/src/components/MatchInsightsPanel.tsx#L1-L133), and [web/public/sw.js](web/public/sw.js#L1-L76).

30. **What developer-experience tooling ships with the repo?**
    - One-command local startup (`npm run demo` -> [scripts/demo.ts](scripts/demo.ts#L10-L67)), idempotent seed ([src/db/seed.ts](src/db/seed.ts#L9-L66)), OpenAPI 3.0.3 contract spec ([openapi.yaml](openapi.yaml#L1-L369)), and GitHub Actions Postgres CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)).
