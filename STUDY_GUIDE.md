# Krikbuzz Live — Beginner Study Guide & 40 Interview Q&As

A plain-English walkthrough of how Krikbuzz Live works end-to-end, with exact file paths and verified line ranges for every step, followed by 40 concise interview questions and answers.

---

## Part 1: Four Core Request Paths (Step-by-Step for Beginners)

### 1. The Life of a Live Ball (Simulator → DB → WebSocket → Client UI)

```text
2.5s timer / Admin POST /simulate
   └─► MatchSimulator.advanceBallsOnLeader()  [1-RT atomic CTE: UPDATE matches + INSERT balls]
         ├─► 1. onBallPersisted()
         │     ├─ wsHub.broadcastBall()             [Immediate WS send (sentAt) + Redis Pub/Sub]
         │     ├─ dispatchCommentaryForBall()       [Async cache/25-ball batch/template -> type:"commentary"]
         │     └─ generateInningsSummary()          [Async when innings ends -> type:"innings_summary"]
         └─► 2. enqueueSettlement()                 [Off critical path: score completed overs idempotently]
```

1. **Trigger (Timer or Admin Click):**
   - Every `2,500 ms`, the single leader's `tickTimer` ([src/engine/simulator.ts](src/engine/simulator.ts#L477-L484)) enqueues a 1-ball step onto `stepChain` via `enqueue()` ([src/engine/simulator.ts](src/engine/simulator.ts#L503-L507)).
   - Manual admin triggers enter `POST /api/matches/:id/simulate` ([src/routes/matches.ts](src/routes/matches.ts#L126-L137)) guarded by `requireAuth` + `requireRole('admin')` ([src/middleware/auth.ts](src/middleware/auth.ts#L64-L98)), calling `simulator.stepMatch()` ([src/engine/simulator.ts](src/engine/simulator.ts#L514-L545)) which shares the exact same `enqueue()` chain so manual steps never collide with the timer.
2. **Persist First in One Atomic PostgreSQL Round Trip:**
   - The leader holds warmed `LeaderMatchState` in memory (`warmLeaderState()` at [src/engine/simulator.ts](src/engine/simulator.ts#L551-L629)) and precomputes the next ball plan (`computePreparedPlan()` at `L139-L173`), rolling cycles on innings/script completion or resolving recovery position via `ballKey` (`resolveNextDeliveryIndex()` at `L219-L256`).
   - Inside `advanceBallsOnLeader()` ([src/engine/simulator.ts](src/engine/simulator.ts#L682-L804)), `executeSingleRoundTripStep()` (`L631-L659`) runs ONE autocommit Postgres CTE (`SINGLE_ROUND_TRIP_STEP_SQL` at `L89-L137`) that optimistically checks `(last_seq, current_cycle)` on `matches`, increments `last_seq` monotonically, inserts the delivery into `balls` (`UNIQUE (match_id, seq)` at [src/db/schema.sql](src/db/schema.sql#L42)) with `created_at = clock_timestamp()`, and returns the joined match+ball row cleanly.
3. **Derive State in Memory:**
   - Pure function `deriveMatchScoreboard()` ([src/engine/scoring.ts](src/engine/scoring.ts#L443-L499)) recomputes runs, wickets, overs, CRR/RRR, batters, bowlers, fall of wickets, partnerships, and shot zones from the committed deliveries, and precomputes the next delivery off the wire.
4. **Broadcast Immediately & Record `commitToBroadcastMs` (Never Block on AI or Settlement):**
   - `onBallPersisted` ([src/index.ts](src/index.ts#L72-L99)) calls `wsHub.broadcastBall(ball)` **first** ([src/ws/hub.ts](src/ws/hub.ts#L326-L345)): stamps `sentAt`, sends `{"type":"ball","seq":...,"sentAt":...}` to all local room sockets, records broadcast latency ([src/lib/metrics.ts](src/lib/metrics.ts#L38-L53)), and publishes to Redis (`originId` stamped in [src/ws/pubsub.ts](src/ws/pubsub.ts#L58-L117)) if `REDIS_URL` is configured. Right afterward, `simulator.ts` logs `commitToBroadcastMs` (`L771`).
   - Prediction settlement runs off the hot path via `enqueueSettlement()` ([src/engine/simulator.ts](src/engine/simulator.ts#L661-L680)), and AI commentary runs async afterward (`dispatchCommentaryForBall` at [src/ai/commentary.ts](src/ai/commentary.ts#L384-L454)), emitting `{"type":"commentary","seq":...}` later so slow or unavailable LLMs never delay the ball feed.
5. **Client Receives & Re-Derives UI:**
   - `createMatchWsClient()` ([web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L35-L94)) parses the incoming frame (`L54-L66`), updates `lastSeq`, and passes the ball into [MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L211-L296), which updates `balls` state (isolated per `cycle`) and recomputes `scoreboard` and `insights` in `useMemo` ([web/src/pages/MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L336-L354)).

| Step | File | Line Range |
| :--- | :--- | :--- |
| Leader advisory lock & 2.5 s timer | [src/engine/simulator.ts](src/engine/simulator.ts#L440-L507) | `L440-L507` |
| 1-RT atomic CTE ball insert (`clock_timestamp()`) | [src/engine/simulator.ts](src/engine/simulator.ts#L89-L137), [L631-L804](src/engine/simulator.ts#L631-L804) | `L89-L137`, `L631-L804` |
| Pure scoreboard derivation | [src/engine/scoring.ts](src/engine/scoring.ts#L187-L499) | `L187-L499` |
| Broadcast first, async AI commentary/summary | [src/index.ts](src/index.ts#L72-L99) | `L72-L99` |
| Hub local dispatch + Redis Pub/Sub relay | [src/ws/hub.ts](src/ws/hub.ts#L324-L360) | `L324-L360` |
| Frontend WS client & live UI state merge | [web/src/pages/MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L177-L354) | `L177-L354` |

---

### 2. Reconnect Replay (Zero Gaps, Zero Duplicates, No `?since=0`)

If a user's Wi-Fi drops for 30 seconds, balls bowled during that outage exist in Postgres, while new balls keep firing while the server runs the replay query. Here is how both paths join without gaps or duplicates:

1. **Client Never Sends `?since=0`:**
   - `buildWsUrl()` ([web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L23-L33)) only adds `&since=${lastSeq}` when `lastSeq > 0`. On first page load (`lastSeq === 0`), `since` is omitted.
2. **Client Reconnects with Exponential Backoff + Jitter:**
   - On socket close ([web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L72-L81)), `scheduleReconnect()` waits `Math.min(15_000, 500 * 2 ** attempt)` plus random jitter (`0–400 ms`) to prevent thundering-herd reconnect storms, while [MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L182-L189) saves `disconnectBaselineSeqRef`.
3. **Server Registers Socket in Buffering Mode *Before* DB Query:**
   - `server.on('upgrade')` ([src/ws/hub.ts](src/ws/hub.ts#L142-L171)) validates `matchId` and `since`.
   - `wss.on('connection')` ([src/ws/hub.ts](src/ws/hub.ts#L173-L190)) immediately adds the client to `rooms` with `buffering = true` and `buffer = []` **before** touching Postgres. Any live ball emitted while the SQL query is running lands in `entry.buffer` via `dispatchFrame()` ([src/ws/hub.ts](src/ws/hub.ts#L129-L139)).
4. **DB Replay (`since` Present vs Omitted):**
   - `since !== null` queries `WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC` ([src/ws/hub.ts](src/ws/hub.ts#L228-L238)).
   - `since === null` (fresh browser) queries `WHERE match_id = $1 AND cycle = $2 ORDER BY seq ASC` ([src/ws/hub.ts](src/ws/hub.ts#L239-L248)) so initial loads stay compact even after hours of simulation.
5. **Atomic Synchronous Buffer Flush & Dedupe:**
   - After sending all replayed DB rows and recording `maxReplayedSeq` ([src/ws/hub.ts](src/ws/hub.ts#L254-L270)), Node swaps `entry.buffering = false` and loops over `entry.buffer` synchronously ([src/ws/hub.ts](src/ws/hub.ts#L273-L287)), skipping any queued frame with `seq <= entry.lastSentSeq` (`L280`).
6. **Catch-Up UI Banner & Socket Safety:**
   - On reconnect completion, [MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L194-L209) summarizes missed runs, boundaries, and wickets in a dismissible Catch-Up banner. Meanwhile, [src/ws/hub.ts](src/ws/hub.ts#L117-L127, L297-L312) drops slow sockets (> `128 KB` buffered) and dead sockets missing 25 s `ping`/`pong`.

| Step | File | Line Range |
| :--- | :--- | :--- |
| URL builder (omit `since` when `0`) & backoff + jitter | [web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L23-L81) | `L23-L81` |
| Upgrade validation & initial `buffering = true` | [src/ws/hub.ts](src/ws/hub.ts#L142-L190) | `L142-L190` |
| Replay SQL (`seq > since` vs current `cycle`) | [src/ws/hub.ts](src/ws/hub.ts#L227-L270) | `L227-L270` |
| Synchronous buffer drain + `seq <= lastSentSeq` dedup | [src/ws/hub.ts](src/ws/hub.ts#L272-L287) | `L272-L287` |
| Heartbeat & `128 KB` slow-consumer eviction | [src/ws/hub.ts](src/ws/hub.ts#L117-L127), [L297-L312](src/ws/hub.ts#L297-L312) | `L117-L127`, `L297-L312` |
| Reconnect Catch-Up summary UI | [web/src/pages/MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L180-L209) | `L180-L209` |

---

### 3. The Prediction Lock (Transactional Over Guard & Idempotent Points)

A fan predicts `"0-5"`, `"6-10"`, or `"11+"` runs for the **next** 1-based over. That prediction must lock the instant the 1st delivery of that over is bowled—even under simultaneous requests or a race with the simulator timer.

1. **Zod Validation & Route Entry:**
   - `POST /api/matches/:id/predictions` ([src/routes/predictions.ts](src/routes/predictions.ts#L19-L31)) checks `requireAuth` (`401`) and `createPredictionSchema` (`innings: 1|2`, `over: 1..20`, `bucket`, returning `400` on invalid input).
2. **Row-Level Serialization Against the Simulator:**
   - `placePrediction()` ([src/engine/predictions.ts](src/engine/predictions.ts#L86-L190)) begins a Postgres transaction (`L97`) and executes `SELECT ... FROM matches WHERE id = $1 FOR UPDATE` (`L100-L106`). Because `simulator.advanceBallsOnLeader()` acquires the exact same row lock (`FOR UPDATE`), a ball insert and a late prediction request strictly queue one behind the other.
3. **Server-Side Over Lock Check (`409`):**
   - Checks `balls` for `(match_id, cycle, innings, over_num)` (`L110-L121`): if even 1 delivery exists (including a wide or no-ball), throws `AppError(409, "Over ... is already locked")`.
   - Reconstructs `deriveMatchScoreboard()` (`L123-L142`) and verifies `(params.innings, params.over)` equals `scoreboard.openPrediction` (`L148-L169`), returning `409` if the match cycle completed or the target over is already past/not yet open.
4. **Database Duplicate Protection (`409`):**
   - Inserts into `predictions` (`UNIQUE (user_id, match_id, cycle, innings, over_num)` at [src/db/schema.sql](src/db/schema.sql#L58)); if two concurrent requests pass simultaneously before insert, Postgres raises `23505`, caught on `L182-L185` and returned as `409`. (Verified by our 20-request concurrency race test yielding strictly `1x 201` and `19x 409`.)
5. **Idempotent Scoring (`10 / 3 / 0` Points):**
   - When an over completes, `settleCompletedOvers()` ([src/engine/predictions.ts](src/engine/predictions.ts#L198-L276)) selects unsettled predictions `WHERE settled_at IS NULL FOR UPDATE`, computes `10` (exact) / `3` (adjacent) / `0` points via `calculateBucketPoints()` (`L43-L51`), and runs `UPDATE predictions ... WHERE id = $1 AND settled_at IS NULL RETURNING ...` (`L230-L235`). Only returned rows increment `leaderboard_scores` (`L251-L263`), so re-running settlement never double-awards points.

| Step | File | Line Range |
| :--- | :--- | :--- |
| Zod schema & auth route | [src/routes/predictions.ts](src/routes/predictions.ts#L11-L31) | `L11-L31` |
| Lock `matches FOR UPDATE`, over check & `409` | [src/engine/predictions.ts](src/engine/predictions.ts#L86-L190) | `L86-L190` |
| `UNIQUE` constraint & leaderboard table | [src/db/schema.sql](src/db/schema.sql#L48-L69) | `L48-L69` |
| Open next over computation | [src/engine/scoring.ts](src/engine/scoring.ts#L379-L437) | `L379-L437` |
| Idempotent `settled_at IS NULL` scoring | [src/engine/predictions.ts](src/engine/predictions.ts#L198-L276) | `L198-L276` |

---

### 4. Ask-the-Match Grounding (How Invented Stats Are Impossible)

Instead of passing scoreboard text to an LLM and trusting it to do math, **Ask the Match** uses a strict 4-stage guardrail pipeline:

1. **Auth & Scoreboard Load:**
   - `POST /api/matches/:id/ask` ([src/routes/ask.ts](src/routes/ask.ts#L17-L29)) requires a valid JWT (`401`), trims `question` (max `300` chars, `400` on invalid), loads current-cycle state (`loadCurrentCycleScoreboard`), and calls `answerMatchQuestion()` ([src/ai/ask.ts](src/ai/ask.ts#L383-L479)).
   - Protected by live-feed-first load shedding in [src/app.ts](src/app.ts#L97).
2. **LLM Pick Constrained to 8 Typed Intents (Zero SQL):**
   - `askIntentSchema` ([src/ai/ask.ts](src/ai/ask.ts#L15-L32)) restricts Groq/Gemini JSON output strictly to `get_score`, `get_top_scorer`, `get_best_bowler`, `get_batter_stats`, `get_over_summary`, `get_run_rate`, `get_required_rate`, or `unsupported`.
   - The user's question is `<`/`>`-escaped inside `<user_question>` XML tags (`L395-L419`) so prompt injections cannot alter the schema. If the LLM is offline, timed out, or fails Zod parsing, `pickQueryDeterministically()` ([src/ai/ask.ts](src/ai/ask.ts#L292-L337)) selects the typed query locally.
3. **Server Computes Every Number & Refuses Unanswerable Questions:**
   - `executeTypedQuery()` ([src/ai/ask.ts](src/ai/ask.ts#L76-L290)) computes all numeric `facts` and a deterministic `templateAnswer` strictly from `deriveMatchScoreboard()`. Questions about weather, winners, future overs (`over 19` in over `2`), unbatted players, or 2nd-innings RRR during innings 1 set `answerable: false` and return explicit refusal text (`L429-L436`).
4. **Numeric Grounding Verification Gate:**
   - If the LLM phrases the final sentence (`L439-L468`), `verifyNumericGrounding(candidate, outcome.facts)` ([src/ai/ask.ts](src/ai/ask.ts#L373-L381)) scans every integer/decimal in `candidate` and rejects the reply unless **every single number** exists inside `outcome.facts` (via `collectAllowedNumbers()`, `L339-L367`). Any hallucinated or injected number (e.g., `"Kohli scored 200"`) falls back immediately to the server-computed `templateAnswer` (`L461-L467`).

| Step | File | Line Range |
| :--- | :--- | :--- |
| Ask endpoint & Zod input check | [src/routes/ask.ts](src/routes/ask.ts#L9-L29) | `L9-L29` |
| 8 typed intents schema (`askIntentSchema`) | [src/ai/ask.ts](src/ai/ask.ts#L15-L34) | `L15-L34` |
| Pure server query execution & refusals | [src/ai/ask.ts](src/ai/ask.ts#L76-L290) | `L76-L290` |
| Deterministic offline intent fallback | [src/ai/ask.ts](src/ai/ask.ts#L292-L337) | `L292-L337` |
| Numeric grounding gate & full Ask orchestrator | [src/ai/ask.ts](src/ai/ask.ts#L339-L479) | `L339-L479` |

---

## Part 2: 40 Interview Questions & Short Answers

### A. Architecture, Postgres & Deployment (Q1–Q10)

1. **Why deploy backend, WebSockets, simulator, and Vite frontend in one Render service?**
   - Avoids split-origin cookie/CORS/WebSocket proxy headaches on free tiers and fits within one Render Free instance ([src/index.ts](src/index.ts#L62-L107), [src/app.ts](src/app.ts#L116-L123)).
2. **Why Supavisor Session Pooler (`:5432`) instead of Direct (`:5432`) or Transaction (`:6543`)?**
   - Render Free lacks outbound IPv6 (direct Supabase host is IPv6-only), while Transaction Mode (`:6543`) breaks session-level advisory locks; Session Pooler (`:5432`) supports IPv4 and persistent sessions ([src/db/pool.ts](src/db/pool.ts#L24-L64)).
3. **How do you guarantee local tests and dev never corrupt live production `"public"` data?**
   - `resolveDatabaseTarget()` enforces non-`"public"` schemas locally/in tests and blocks running tests without an isolated `TEST_DATABASE_URL` ([src/db/testGuard.ts](src/db/testGuard.ts#L58-L112)), while `assertSafeSchema()` refuses simulator boot on `"public"` outside production ([src/engine/simulator.ts](src/engine/simulator.ts#L191-L198)).
4. **Why pass `options: "-c search_path=..."` at connection creation instead of running `SET search_path` on connect events?**
   - Setting `search_path` in PostgreSQL startup options applies immediately at handshake for every pooled query and dedicated lock client without race conditions or `pg` connect-listener deprecations ([src/db/pool.ts](src/db/pool.ts#L30-L59)).
5. **Why refuse production boot if `JWT_SECRET` or seed passwords are missing?**
   - Hardcoded fallback secrets allow trivial JWT forgery in misconfigured deploys; `loadConfig()` throws before listening if `NODE_ENV=production` lacks `JWT_SECRET` (≥32 chars) or seed passwords ([src/config.ts](src/config.ts#L42-L57)).
6. **How does the server survive transient Postgres blips at startup?**
   - `withDbRetry()` wraps startup migrations and seeding with exponential backoff + jitter ([src/db/pool.ts](src/db/pool.ts#L66-L85), [src/index.ts](src/index.ts#L20-L38)).
7. **Why separate `/api/health` from `/api/health/db`?**
   - `/api/health` answers `200 {"status":"ok"}` immediately for keep-alive uptime pings so DB micro-blips don't restart the server, whereas `/api/health/db` runs `SELECT 1` and returns `503` if Postgres fails ([src/routes/health.ts](src/routes/health.ts#L6-L18)).
8. **How are schema migrations kept safe on redeploys?**
   - Every table and index uses `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` inside `CREATE SCHEMA IF NOT EXISTS` ([src/db/migrate.ts](src/db/migrate.ts#L20-L35), [src/db/schema.sql](src/db/schema.sql#L1-L106)); tested by running `runMigrations()` back-to-back idempotently ([tests/reliability.test.ts](tests/reliability.test.ts#L70-L73)).
9. **What happens during graceful shutdown on Render redeploys (`SIGTERM`)?**
   - Stops load shedder sampling, awaits in-flight simulator steps and releases the Postgres advisory lock, closes WS clients, closes Redis Pub/Sub clients, drains HTTP server, and ends `pg.Pool` cleanly ([src/index.ts](src/index.ts#L110-L125)).
10. **What prevents secrets from appearing in runtime logs?**
    - `sanitizeLogMeta()` in the structured logger recursively redacts keys matching `password`, `secret`, `token`, `authorization`, `apiKey`, and `databaseUrl` before serialization ([src/lib/logger.ts](src/lib/logger.ts#L6-L52)).

### B. Auth, Security & Input Validation (Q11–Q17)

11. **How is privilege escalation blocked during signup?**
    - `signupSchema` accepts only `{ email, password, name }` and `INSERT INTO users` hardcodes `'fan'`, ignoring any `role` in request body ([src/routes/auth.ts](src/routes/auth.ts#L11-L39)).
12. **How are passwords stored and checked?**
    - Hashed with `bcrypt` cost `10` (`$2b$10$...`) on signup and seed, compared via constant-time `bcrypt.compare` on login ([src/routes/auth.ts](src/routes/auth.ts#L27-L68), [src/db/seed.ts](src/db/seed.ts#L22-L25)).
13. **How are expired, tampered, or bad-role JWTs handled?**
    - `verifyToken()` runs `jwt.verify()`, checks positive integer `sub` and `'fan' | 'admin'` role, and rejects all failures with `401` ([src/middleware/auth.ts](src/middleware/auth.ts#L50-L83)).
14. **Why are HTTP `400`, `409`, `413`, `422`, and `429` separated?**
    - `400` handles Zod/JSON syntax validation errors, `409` handles locked/duplicate predictions or duplicate signup emails, `413` handles > `100 KB` payloads (`entity.too.large`), `422` is reserved exclusively for chat moderation blocks, and `429` handles rate limits ([src/middleware/error.ts](src/middleware/error.ts#L16-L59)).
15. **How does login rate limiting get the true fan IP behind Render's load balancer?**
    - `app.set('trust proxy', config.trustProxy)` parses `X-Forwarded-For` before `loginRateLimiter` keys buckets by `req.ip` ([src/app.ts](src/app.ts#L35), [src/middleware/rateLimit.ts](src/middleware/rateLimit.ts#L62-L68)).
16. **What HTTP security headers and CORS protections exist?**
    - Disables `X-Powered-By`, sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and enforces allowlist CORS so foreign origins like `https://evil.example` never receive `Access-Control-Allow-Origin` ([src/app.ts](src/app.ts#L34-L78)).
17. **How is SQL injection prevented?**
    - Every Postgres query in [src/routes/](src/routes/), [src/engine/](src/engine/), and [src/ai/](src/ai/) uses positional `$1, $2` parameterized statements—never string-interpolated user input.

### C. Scoring Engine, Simulator & Predictions (Q18–Q26)

18. **Why compute scoreboard state with one pure function instead of updating `score` columns?**
    - `deriveMatchScoreboard()` eliminates state-drift bugs across restarts/replays and shares one source of truth between backend routes and React via [web/src/lib/scoring.ts](web/src/lib/scoring.ts#L1-L3) ([src/engine/scoring.ts](src/engine/scoring.ts#L443-L499)).
19. **How do wides and no-balls differ in T20 scoring math?**
    - Neither increments `legalBalls` (`overs` like `14.3` use legal balls / 6); wides do not add to striker `balls` faced (`L243-L245`), whereas no-balls count toward striker `balls` faced and `runsOffBat` ([src/engine/scoring.ts](src/engine/scoring.ts#L19-L249)).
20. **How did you validate the scoring engine beyond manual unit cases?**
    - Tested across 50 randomized 2-innings T20 matches (`runs`, `wickets`, `legalBalls`, `overs`, `runRate`, target chases) compared against an independent reference cricket calculator ([tests/audit.scoring.property.test.ts](tests/audit.scoring.property.test.ts#L130-L199)).
21. **Why hold the simulator advisory lock on a dedicated `pg.Client` instead of `pg.Pool`?**
    - Postgres session advisory locks (`pg_try_advisory_lock`) bind to one TCP session; a pooled query could check out different connections or fail to detect socket drop. One dedicated `pg.Client` listens for `error`/`end` and immediately halts ticking until re-acquired ([src/engine/simulator.ts](src/engine/simulator.ts#L425-L501)).
22. **Why won't automated tests contend with the live simulator's advisory lock on a shared database?**
    - Postgres advisory locks are cluster/database-wide rather than schema-scoped, so `computeMatchAdvisoryLockKeys()` hashes `(nodeEnv, schema)` into `namespaceKey` alongside `matchId` into `resourceKey` ([src/db/advisoryLock.ts](src/db/advisoryLock.ts#L26-L36)).
23. **What happens if `seq` is advancing and you delete `demo` balls older than 6 hours?**
    - `pruneDemoBallsOlderThan(6, 'demo', { preserveCurrentCycle: true })` deletes finished-cycle old rows while keeping active-cycle deliveries up to 24h, `matches.last_seq` preserves the monotonic watermark, and `resolveNextDeliveryIndex()` resumes by `ballKey` rather than `cycleBalls.length` ([src/engine/simulator.ts](src/engine/simulator.ts#L194-L256)).
24. **How do you guarantee a prediction right on the 1st-ball boundary locks cleanly?**
    - `placePrediction()` locks `matches FOR UPDATE` inside a Postgres transaction ([src/engine/predictions.ts](src/engine/predictions.ts#L100-L121)), while the simulator's `SINGLE_ROUND_TRIP_STEP_SQL` executes an `UPDATE matches ...` CTE ([src/engine/simulator.ts](src/engine/simulator.ts#L89-L137)). Postgres's row-level write lock on `matches` strictly serializes the ball insert against any concurrent prediction.
25. **How does the leaderboard break ties and compute streaks/accuracy?**
    - Ordered by `total_points DESC, exact_hits DESC, predictions_count ASC, user_id ASC`, with `accuracyPct = round((exactHits / count) * 100)` and `currentStreak` counting consecutive `points > 0` settled predictions backwards ([src/engine/predictions.ts](src/engine/predictions.ts#L278-L338)).
26. **How is the `"Fan of the Over"` badge chosen?**
    - Finds the latest settled `(cycle, innings, over_num)` and picks the highest `points > 0` prediction ordered by `points DESC, created_at ASC, id ASC` ([src/engine/predictions.ts](src/engine/predictions.ts#L340-L391)).

### D. WebSockets, AI, Reliability & Scale (Q27–Q40)

27. **How does `/ws` avoid missing balls or sending duplicates during reconnect replay?**
    - Registers sockets with `buffering = true` *before* querying Postgres, buffers concurrent broadcasts during replay, and flushes synchronously afterward skipping `seq <= lastSentSeq` ([src/ws/hub.ts](src/ws/hub.ts#L173-L287)).
28. **Why must the React client omit `?since` on initial mount instead of sending `?since=0`?**
    - `?since=0` asks Postgres for every retained row across multiple cycles; omitting `since` tells [src/ws/hub.ts](src/ws/hub.ts#L239-L248) to replay only the current cycle, while reconnects send `?since=${lastSeq}` ([web/src/lib/wsClient.ts](web/src/lib/wsClient.ts#L23-L33)).
29. **How do 25 s heartbeats and `128 KB` buffer caps protect Node RAM?**
    - Missed `pong` heartbeats terminate half-open sockets every `25 s`, and `safeSend()` terminates slow readers when `ws.bufferedAmount > 128 KB` ([src/ws/hub.ts](src/ws/hub.ts#L117-L127, L297-L312)).
30. **How does Phase 7 G1 scale WebSockets across multiple processes when `REDIS_URL` is set?**
    - `createRedisBroadcastBus()` connects `pubClient` + `subClient` over Redis Pub/Sub (`krikbuzz:broadcast`); each hub sends locally first and stamps `originId` so it drops its own Redis echo while peer instances deliver to their sockets ([src/ws/pubsub.ts](src/ws/pubsub.ts#L58-L117), [src/ws/hub.ts](src/ws/hub.ts#L315-L350)).
31. **How does moderation catch Hindi, Telugu, and English abuse offline without leaking prompts?**
    - `isBlocklistedText()` normalizes leetspeak, collapses spaced single letters and trailing character stretches, and matches Latin + script blocklists locally (`422`), then isolates non-blocked text in escaped `<untrusted_chat_message>` XML tags for Groq fallback ([src/ai/moderation.ts](src/ai/moderation.ts#L93-L220)).
32. **Why pre-generate commentary in 25-ball batches and push `type: "commentary"` separately?**
    - Avoids burning free-tier daily quotas at 1 ball / 2.5 s (~34,560 balls/day), pre-fetches upcoming blocks via `scheduleNextBlockLookahead()` (`idx % 25 >= 15`), and ensures `wsHub.broadcastBall(ball)` always fires before `dispatchCommentaryForBall()` ([src/ai/commentary.ts](src/ai/commentary.ts#L248-L454), [src/index.ts](src/index.ts#L74-L82)).
33. **How does Ask the Match block fabricated statistics under prompt injection?**
    - Constrains LLM output to `askIntentSchema` (8 typed functions, never SQL), computes `facts` server-side, refuses unanswerable intents, and rejects any phrasing containing digits outside `facts` via `verifyNumericGrounding()` ([src/ai/ask.ts](src/ai/ask.ts#L15-L479)).
34. **How are G2 Innings Summary and Win Probability calculated without hallucination?**
    - Both extract numbers exclusively from `deriveMatchScoreboard()`: G2 validates optional LLM bullets via `verifyNumericGrounding()` ([src/ai/summary.ts](src/ai/summary.ts#L120-L246)), and win probability runs the documented `logistic-t20-v1` sigmoid in code ([src/engine/insights.ts](src/engine/insights.ts#L3-L251)).
35. **How do Groq/Gemini quotas stay isolated so chat moderation neither stalls `429` limits nor starves Ask?**
    - Chat checks `chatRateLimiter` (5/10 s) *before* moderation ([src/routes/chat.ts](src/routes/chat.ts#L79-L83)). Batch commentary (`gemini-3.5-flash-lite`) and interactive Ask (`openai/gpt-oss-20b`) use RPM-paced `ProviderRunner` queues, while `completeModeration()` runs on an isolated fast lane with `<= 1.8 s` timeout, bounded concurrency (`4`), no RPM spacing, and a `<= 40%` Groq budget cap that yields whenever Ask has queued work ([src/ai/llm.ts](src/ai/llm.ts#L207-L315)).
36. **How does live-feed-first load shedding work?**
    - `createLoadShedder()` monitors event-loop p95 lag (`monitorEventLoopDelay`) and returns `503 Retry-After: 2` only on secondary routes (`/ask`, `/summary`, `POST /chat`, `POST /reactions`), keeping `/api/health`, `/matches/:id/balls`, and `/ws` flowing ([src/middleware/loadShed.ts](src/middleware/loadShed.ts#L22-L68), [src/app.ts](src/app.ts#L96-L101)).
37. **What does `/api/metrics` expose and who can read it?**
    - Guarded by `requireRole('admin')`, returns live `wsConnections`, rolling `broadcastLatencyMs` percentiles, `llmQueueDepth`, `loadShed` status, RSS memory, and uptime ([src/routes/metrics.ts](src/routes/metrics.ts#L15-L44), [src/lib/metrics.ts](src/lib/metrics.ts#L33-L91)).
38. **How are `360 px` responsiveness, Dark/Light contrast, and motion sensitivity handled?**
    - Responsive wrapping tabs with arrow-key ARIA roles, `overflow-x-hidden`, Light theme WCAG AA CSS rules (`slate-400`+ muted text), `@media (prefers-reduced-motion: reduce)` animations, and Chrome headless `scrollWidth === 360` checks across all views ([web/src/index.css](web/src/index.css#L12-L106), [web/src/pages/MatchCentrePage.tsx](web/src/pages/MatchCentrePage.tsx#L533-L668)).
39. **How does PWA offline mode handle poor mobile connectivity without hiding live errors?**
    - [web/public/sw.js](web/public/sw.js#L25-L76) serves network-first cached `/api/matches` and scorecard snapshots when offline, [web/src/App.tsx](web/src/App.tsx#L117-L124) displays an explicit offline banner, and reconnecting updates via `?since=<lastSeq>` plus the Catch-Up banner.
40. **What breaks first at 100,000 concurrent fans, backed by your measured numbers?**
    - **Measured baselines (`scripts/loadtest.ts` + live Render `/api/metrics`):**
      - **Calibrated Live Render (`50` WS clients, `12 s`, `300` deliveries):** `50/50` connected, `0` missing/dups/gaps, `persistToReceiveMs` `p50=246 ms / p95=581 ms / max=945 ms`, `sentToReceiveMs` `p50=209 ms / p95=259 ms`, `fanoutSpreadMs` `p50=3 ms / p95=14 ms`.
      - **Live Render Server (`/api/metrics`):** `109 MB` RSS, `0 ms` event-loop lag, `commitToBroadcastMs` `p50=0.57 ms / p95=0.98 ms` (`max=2.73 ms`).
      - **Localhost `127.0.0.1` (`50` WS clients):** `p50=1 ms / p95=7 ms / max=12 ms` WS fan-out spread.
    - **What breaks first at `100,000` (`2,000x` scale):**
      1. **RAM & File Descriptors:** At `~25–40 KB` per TLS/WebSocket socket, `100,000` connections require `~2.5–4.0 GB` RAM, crashing a `512 MB` Render Free container (`109 MB` base RSS) and exhausting `ulimit -n` long before 100k.
      2. **Single-Event-Loop Broadcast Saturation:** Scaling `~7–14 ms` `p95` spread across `50` sockets (`~0.14–0.28 ms/socket` serial JSON/write work) to `100,000` sockets in one loop stalls fan-out to `~14–28 s`, breaking the `< 1 s` SLA and tripping event-loop load shedding.
      3. **Reconnect DB Storm:** Simultaneous mobile reconnects hitting `SELECT ... FROM balls` flood `pg.Pool(max: 8)` (`max` on Supabase Free).
    - **Fix:** Shard `20–50` stateless WS edge nodes (~2k–5k sockets each) behind G1 Redis Pub/Sub ([src/ws/pubsub.ts](src/ws/pubsub.ts#L58-L117)), serialize the ball frame once per match tick, serve recent `?since=` catch-ups from a Redis 500-ball ring buffer (zero Postgres hits), and move rate limits/reads to Redis + read replicas.
