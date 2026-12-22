# Krikbuzz Live — 20-Minute Code Walkthrough Q&A (25 Questions)

Prepared for the post-submission walkthrough. Every answer uses plain English and points to the exact file implementing it.

---

### Architecture, Deployment & Safety

1. **How is the app structured and deployed on Render as a single service?**
   - One Node + Express 5 + `ws` process in `src/index.ts` serves REST endpoints (`/api/*`), WebSocket upgrades (`/ws`) on the same `http.Server`, and the compiled React/Vite frontend (`web/dist`) via Express static middleware and the Express 5 `/{*splat}` catch-all route in `src/app.ts`.

2. **Why did you use Supabase Supavisor Session Mode (`:5432`) instead of Direct (`:5432`) or Transaction Mode (`:6543`)?**
   - Render Free Web Services use outbound IPv4, whereas Supabase direct `db.*.supabase.co:5432` is IPv6-only. Meanwhile, Supavisor Transaction Mode (`:6543`) reassigns underlying Postgres connections per transaction, breaking session-level advisory locks. Supavisor Session Mode (`pooler.supabase.com:5432`) supports IPv4 AND persistent session state (`src/db/pool.ts`).

3. **How do you guarantee local runs and tests never touch the live `public` database?**
   - `src/db/testGuard.ts` (`resolveDatabaseTarget`) enforces `TEST_DATABASE_URL` with an isolated schema (`krikbuzz_test`) during tests, refuses `schema = "public"` outside `NODE_ENV=production`, and `src/db/pool.ts` sets Postgres startup `options: "-c search_path=<schema>"` so queries stay isolated without touching `public`. `src/engine/simulator.ts` (`assertSafeSchema`) also explicitly refuses starting the simulator on `"public"` outside production.

4. **Why do you refuse production startup without `JWT_SECRET` or seed passwords?**
   - `src/config.ts` (`loadConfig`) validates env vars with Zod and contains zero hardcoded secret or password fallbacks. In `NODE_ENV=production`, missing `DATABASE_URL`, `JWT_SECRET` (<32 chars), `SEED_ADMIN_PASSWORD`, or `SEED_FAN_PASSWORD` throws immediately at boot before Express starts listening.

5. **Why are there two health endpoints (`/api/health` and `/api/health/db`)?**
   - `GET /api/health` (`src/routes/health.ts`) returns `{"status":"ok"}` fast for Render health checks and external 5-minute uptime pings without failing if the DB blips. `GET /api/health/db` runs `SELECT 1` and returns `503` if Postgres is unavailable.

---

### Auth & Security (M1, M5)

6. **How do you prevent privilege escalation on signup?**
   - In `src/routes/auth.ts`, `signupSchema` (Zod) parses only `{ email, password, name }`—stripping any extra `role` field—and the `INSERT INTO users` SQL statement hardcodes `'fan'`. Admin privileges can only come from seeded accounts or explicit DB updates, and `requireRole('admin')` (`src/middleware/auth.ts`) guards `POST /api/matches/:id/simulate` (`403` for fans, `401` when unauthenticated).

7. **How is `req.ip` handled accurately behind Render's proxy for login rate limiting?**
   - `src/app.ts` enables `app.set('trust proxy', config.trustProxy)` (default `1`) so Express reads `X-Forwarded-For` from Render's reverse proxy before `loginRateLimiter` (`src/middleware/rateLimit.ts`) keys buckets by `req.ip`.

8. **Why do validation errors return `400`, prediction conflicts `409`, and moderation blocks `422`?**
   - `src/middleware/error.ts` maps `ZodError` and malformed JSON `SyntaxError` to `400`. `src/engine/predictions.ts` throws `AppError(409)` when an over is already locked or duplicated. `src/routes/chat.ts` throws `AppError(422)` exclusively when `moderateChatMessage()` blocks abusive text.

9. **How do you defend chat and Ask against XSS and prompt injection?**
   - **XSS:** React renders `{m.text}` in `web/src/components/ChatPanel.tsx` strictly as text nodes (never `dangerouslySetInnerHTML`).
   - **Prompt injection:** `src/ai/moderation.ts` and `src/ai/ask.ts` escape `<` / `>` in user text, wrap it inside `<untrusted_chat_message>` or `<user_question>` XML tags, and instruct the model to treat the block strictly as data rather than instructions.

---

### Scoring Engine & Simulator (M2)

10. **Why derive the entire scoreboard in one pure function instead of storing mutable score columns?**
    - `deriveMatchScoreboard()` in `src/engine/scoring.ts` takes `balls[]` ordered by `seq` and computes runs, wickets, legal balls, `"14.3"` overs, legal-ball CRR, target, RRR, strike rotation, batter/bowler stats, and open prediction overs deterministically. There is no mutable counter in Postgres that can drift out of sync with `balls`.

11. **How do extras (wides, no-balls, byes, leg-byes) affect overs, strike, batters, and bowlers?**
    - In `src/engine/scoring.ts` (`isLegalDelivery`, `rotateStrikeAfterBall`, `applyBallsToInnings`):
      - `wide`: not a legal ball, does not count as batter ball faced, adds `extrasRuns` to team & bowler; rotates strike only if `extrasRuns - 1` is odd (e.g., 2 wides).
      - `noball`: not a legal ball, counts as ball faced and credits `runsOffBat` to batter; adds `runsOffBat + extrasRuns` to team & bowler; rotates strike on odd `runsOffBat`.
      - `bye` / `legbye`: legal ball, counts as ball faced, adds `extrasRuns` to team (not batter or bowler); rotates strike on odd `extrasRuns`.
      - End of over (`legalBalls % 6 === 0`): batters swap ends after any run-crossing swap.

12. **How does the single-leader simulator hold its advisory lock safely?**
    - `MatchSimulator` (`src/engine/simulator.ts`) opens **one dedicated `pg.Client`** (`createDedicatedClient()` in `src/db/pool.ts`) outside the query pool so session state persists. If that connection emits `error` or `end`, it immediately stops the 2.5 s interval and starts a 3 s retry loop. During rolling redeploys, a standby instance keeps serving HTTP/WS and retries until the old instance releases the lock on `SIGTERM`.

13. **Why won't test runs contend with the live simulator's Postgres advisory lock?**
    - Because PostgreSQL advisory locks are database-wide (not per schema), `src/db/advisoryLock.ts` (`computeMatchAdvisoryLockKeys`) hashes both `(nodeEnv, schema)` and `matchId` into two `int4` keys (`pg_try_advisory_lock(namespaceKey, resourceKey)`). Tests in `test:krikbuzz_test` get a completely separate `namespaceKey` from `runtime:public`.

14. **How does `POST /api/matches/:id/simulate` avoid `seq` collisions with the 2.5 s timer?**
    - Both the 2.5 s timer and `stepMatch()` enqueue onto the same serialized async promise chain (`stepChain`) inside `MatchSimulator` (`src/engine/simulator.ts`) AND execute inside `BEGIN ... SELECT ... FROM matches FOR UPDATE ... COMMIT`, alongside `UNIQUE (match_id, seq)` in `balls`.

15. **How do you stay within Supabase's free 500 MB DB limit without resetting `seq` or losing leaderboard points?**
    - `pruneDemoBallsOlderThan(6, 'demo')` deletes `demo` rows from `balls` older than 6 hours. `matches.last_seq` stores the highest persisted `seq` watermark (`Math.max(matches.last_seq, MAX(balls.seq)) + 1`), so `seq` never resets, and `leaderboard_scores` is stored independently of `balls`.

---

### WebSockets & Replay (M3)

16. **How do you guarantee zero gaps and zero duplicates when a client connects during a live delivery?**
    - In `src/ws/hub.ts`, `wss.on('connection')` inserts the socket into the match room **immediately with `buffering = true`** before running the Postgres replay query (`seq > since`, or current cycle if `since` is omitted). Any live ball broadcast while the DB query is running goes into `entry.buffer`. Once DB rows are sent, Node drains `entry.buffer` synchronously on the single thread, discarding any frame with `seq <= maxReplayedSeq`.

17. **Why does the UI never send `?since=0`, and what happens when `since` is omitted?**
    - `web/src/lib/wsClient.ts` (`buildWsUrl`) only appends `&since=<lastSeq>` when `lastSeq > 0`. On initial page load (`lastSeq === 0`), `since` is omitted so `src/ws/hub.ts` replays only the **current cycle** (~1–240 balls) rather than hours of archived cycles. On reconnect after receiving balls, `lastSeq > 0` triggers exact `seq > since` catch-up.

18. **How do you handle dead connections and slow consumers on WebSockets?**
    - `src/ws/hub.ts` runs a 25 s protocol `ping`/`pong` sweep terminating sockets that fail to reply, and `safeSend()` terminates any socket whose `ws.bufferedAmount` exceeds `128 KB` so a stalled client cannot exhaust Node's 512 MB Render memory.

---

### Predictions & Leaderboard (M4)

19. **How is the over lock enforced so a late request right as the ball is bowled cannot sneak in?**
    - `placePrediction()` in `src/engine/predictions.ts` opens a `BEGIN ... COMMIT` transaction, acquires `SELECT ... FROM matches WHERE id = $1 FOR UPDATE` (serializing against `simulator.ts`'s ball-insert transaction), checks `balls` for `(match_id, cycle, innings, over_num)`, verifies `(innings, over)` is the currently open next over, and rejects with `409 Conflict` if the first delivery already exists or `23505` duplicate occurs.

20. **How do you ensure over scoring is idempotent?**
    - `settleCompletedOvers()` (`src/engine/predictions.ts`) runs `UPDATE predictions SET points = $2, settled_at = NOW() WHERE id = $1 AND settled_at IS NULL RETURNING user_id, points` inside a transaction and updates `leaderboard_scores` only from the returned rows. Re-running settlement updates zero rows and adds zero duplicate points.

---

### Moderation, Commentary & Grounded Ask (M5–M6)

21. **How does chat moderation handle Hindi/Telugu abuse in Latin script and LLM outages?**
    - `src/ai/moderation.ts` normalizes leetspeak/punctuation and checks a word-boundary blocklist covering English, Hindi (Latin + Devanagari), and Telugu (Latin + Telugu) abuse first (`422`), then consults Groq `openai/gpt-oss-20b` (cached in-memory LRU) inside `<untrusted_chat_message>` tags. If the LLM is down or `429`, it falls back cleanly to the blocklist. `chatRateLimiter` (`src/routes/chat.ts`) enforces 5 messages per 10 s (`429`) before moderation so spam doesn't drain LLM quota.

22. **Why pre-generate AI commentary in 25-ball batches instead of 1 call per ball?**
    - At 1 ball / 2.5 s (~34,560 balls/day), per-ball live calls would exceed free-tier daily quotas (`100–500 RPD`) and add latency. `generateCommentaryBatch()` (`src/ai/commentary.ts`) requests 25 single-ball lines in one Gemini call (using strictly each ball's own fields), persists them to `ai_commentary_cache` (plus bundled `src/ai/seedCommentary.json`), and `dispatchCommentaryForBall()` runs asynchronously *after* `wsHub.broadcastBall()` so the ball feed is never blocked, falling back to `formatTemplateCommentary()` if slow or unconfigured.

23. **Why did you separate Gemini and Groq across features?**
    - `src/ai/llm.ts` routes 25-ball batch commentary to Gemini (`gemini-3.5-flash-lite`) and reserves Groq (`openai/gpt-oss-20b`) for low-latency realtime Moderation and Ask (with cross-provider fallback and `429` cooldown circuit-breakers). During live smoke testing, we also discovered `gpt-oss-20b` consumes reasoning tokens inside `max_tokens`, so setting `max_tokens >= 1024` prevents empty JSON responses.

24. **How do you prevent Ask the Match from hallucinating cricket statistics?**
    - In `src/ai/ask.ts`, the LLM can only output one of 8 Zod-validated typed intents (`askIntentSchema`)—never SQL. Server code executes `executeTypedQuery()` on `deriveMatchScoreboard()`, returns explicit refusals when data cannot answer (e.g. 2nd-innings required rate during 1st innings), and `verifyNumericGrounding()` verifies every number in any LLM-phrased sentence exists in the computed `facts` JSON—falling back to the deterministic server template on any mismatch.

25. **What breaks first at 100,000 concurrent fans and how does Phase 7 G1 start addressing it?**
    - Single-process WebSocket fan-out (`JSON.stringify` + 100k writes on one event loop / 512 MB RAM) and DB replay storms on reconnect break first. Phase 7 G1 (`src/ws/pubsub.ts` + `src/ws/hub.ts`) decouples simulator persistence from WS fan-out via optional Redis Pub/Sub (`REDIS_URL`), letting multiple stateless WS gateway processes serve fans while one advisory-locked simulator leader publishes each ball once, skipping echoed frames using a per-instance `originId`.

26. **How does Phase 7 G2 (Innings Summary) ensure highlights never contain invented stats?**
    - `src/ai/summary.ts` (`computeInningsSummaryFacts`) calculates innings totals, run rate, top scorer, best bowler, and highest-scoring over purely from `deriveMatchScoreboard()`. Optional LLM phrasing for the 3 bullet highlights passes through `verifyNumericGrounding()`, falling back to `buildTemplateInningsSummary()` if any ungrounded number appears, and is exposed via `GET /api/matches/:id/summary` and pushed asynchronously on innings completion as `type: "innings_summary"`.

27. **How do offline scorecard support, wicket alerts, and voice Ask work on the frontend?**
    - `web/public/sw.js` registers a network-first cache for `/`, built static assets, `/api/matches`, `/api/matches/:id`, and `/api/matches/:id/summary`, paired with an offline banner in `web/src/App.tsx`. Live wicket alerts (`web/src/pages/MatchCentrePage.tsx`) use the browser `Notification` API gated behind user permission and `wsReadyForAlertsRef` (so historical reconnect replays never spam alerts). `web/src/components/AskPanel.tsx` feature-detects Web Speech API `SpeechRecognition` / `webkitSpeechRecognition` and `speechSynthesis` with zero required external keys.
