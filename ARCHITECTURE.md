# Krikbuzz Live — Architecture

## 1. System Architecture

```mermaid
flowchart LR
  User["Mobile / Desktop Browser (React 19 + Vite + Tailwind v4 + PWA SW)"]
  Monitor["Uptime Monitor (5-min GET /api/health)"]

  subgraph Render["Single Render Web Service (Node + Express 5 + ws)"]
    HTTP["Express 5 API (/api/*, Security Headers, CORS, Load Shedder) + Static SPA (web/dist)"]
    Metrics["Admin Telemetry (/api/metrics) & Structured Scrubbing Logger"]
    WS["WebSocket Hub (/ws: buffer + DB replay + dedupe + ping/pong + latency tracker)"]
    Sim["Single-Leader Simulator (2.5 s tick + serialized admin steps)"]
    AI["AI Layer (llm.ts: Gemini 25-ball commentary, Groq mod & Ask, insights.ts)"]
    PubSub["Optional Redis Pub/Sub Fan-out (REDIS_URL, src/ws/pubsub.ts)"]
  end

  subgraph Supabase["Supabase PostgreSQL (Supavisor Session Pooler :5432)"]
    Pool["pg.Pool (max 8, isolated search_path + startup backoff retry)"]
    AdvLock["Dedicated pg.Client (pg_try_advisory_lock(ns, match))"]
  end

  Gemini["Google Gemini API (gemini-3.5-flash-lite)"]
  Groq["Groq API (openai/gpt-oss-20b)"]

  Monitor --> HTTP
  User -->|REST + Bearer JWT| HTTP
  User <-->|WebSocket wss://| WS

  HTTP --> Pool
  HTTP --> Metrics
  Sim -->|1-RT atomic CTE| Pool
  Sim -.->|Session Lock Only| AdvLock
  Sim -->|Persist-before-broadcast| WS
  Sim -->|Non-blocking async| AI
  WS --> Pool
  WS --> Metrics
  AI -->|25-ball batches + cache| Gemini
  AI -->|Moderation + Query Picker| Groq
  WS <-->|Optional cross-instance| PubSub
```

---

## 2. Data Model & Schema Isolation

All tables live inside the active PostgreSQL schema (`public` in Render production, `krikbuzz_dev` in local development, `krikbuzz_test` in automated tests via startup `options: -c search_path=<schema>`):

- **`users`**: `id`, `email` (unique), `password_hash` (`bcrypt` cost 10), `name`, `role` (`'fan' | 'admin'`). Signup hardcodes `'fan'`.
- **`matches`**: `id` (`'demo'`), `title`, `team_a`, `team_b`, `status`, `current_cycle`, `current_script_id`, `last_seq` (monotonic watermark surviving 6-hour `balls` retention pruning).
- **`balls`**: `id`, `match_id`, `seq` (`UNIQUE (match_id, seq)`), `cycle`, `innings`, `over_num` (1-based), `delivery_in_over`, `runs_off_bat`, `extras_type`, `extras_runs`, `is_wicket`, `wicket_kind`, `dismissed_batter`, `striker`, `non_striker`, `bowler`, `script_id`, `ball_key`, `commentary`, `created_at`.
- **`predictions`**: `id`, `user_id`, `match_id`, `cycle`, `innings`, `over_num`, `bucket` (`'0-5' | '6-10' | '11+'`), `points`, `settled_at`, `created_at`, `UNIQUE (user_id, match_id, cycle, innings, over_num)`.
- **`leaderboard_scores`**: `(match_id, user_id)` primary key storing `total_points`, `predictions_count`, `exact_hits` — retained permanently even when `demo` deliveries > 6 h are pruned.
- **`chat_messages`**: `id`, `match_id`, `user_id`, `user_name`, `text`, `created_at`.
- **`ai_commentary_cache`**: `(script_id, ball_key)` primary key storing pre-generated AI commentary lines so script loops never repeat LLM calls.
- **`ball_reactions`**: `id`, `match_id`, `seq`, `user_id`, `emoji` (`'fire' | 'clap' | 'shock' | 'six'`), `UNIQUE (match_id, seq, user_id, emoji)`.

---

## 3. How Gap-Free Replay & Reconnect Works (`src/ws/hub.ts` & `web/src/lib/wsClient.ts`)

If a client opens `/ws` and the server queries Postgres *before* subscribing it to live broadcasts, any ball bowled while the DB query is in flight is lost. Subscribing before querying without tracking `seq` causes duplicates.

**Race-free buffer + replay + dedupe + gap-detection protocol:**
1. On `/ws` upgrade, [src/ws/hub.ts](src/ws/hub.ts) validates `Origin` via `isOriginAllowed()` (`403` on untrusted browser origins), validates `matchId` (`400`), checks `maxClients` (`503`), and registers `ClientEntry` with `buffering = true` and `buffer = []` **before** touching Postgres.
2. Concurrent live broadcasts during DB replay append to `entry.buffer`.
3. Server queries Postgres: `?since=<seq>` replays `WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC` from durable `balls` storage (auto-deletion is disabled by default unless `DEMO_RETENTION_HOURS > 0` is explicitly set); omitting `since` replays **current cycle only** for fast initial loads.
4. **Explicit Replay-Gap Detection:** Both `replayAndFlush()` (`/ws`) and `GET /api/matches/:id/balls?since=` compare returned `seq` values against `since + 1` and `matches.last_seq`. If any sequence range is missing, `/ws` emits `{ type: 'replay_gap', requestedSince, expectedSeq, earliestAvailableSeq, latestSeq }` and REST returns structured `replayGap` metadata — never silently skipping missed balls. During live streaming on a Redis hub, any `seq > lastSentSeq + 1` triggers automatic Postgres catch-up (`replayAndFlush`).
5. Once replayed rows finish and `maxReplayedSeq` is recorded, Node sorts & drains `entry.buffer` synchronously on its single thread, skipping any frame with `seq <= entry.lastSentSeq`, then flips `entry.buffering = false`.
6. **Slow consumers & dead sockets:** `safeSend()` checks `ws.bufferedAmount > 128 KB` and terminates stalled sockets; a 25 s `ping`/`pong` sweep terminates half-open connections.
7. **Client (`web/src/lib/wsClient.ts` & `MatchCentrePage.tsx`):** Never sends `?since=0`, reconnects with exponential backoff (`500 ms * 2^attempt`, cap `15 s`) + jitter (`0–400 ms`), triggers immediate reconnect on `'online'`, handles `replay_gap` banners cleanly, and auto-recovers mid-stream sequence jumps via `api.ballsSince()`.

### Timestamp Semantics (`balls` + WebSocket Frames + `/api/metrics`)
- **`createdAt` (`balls.created_at`):** Stamped inside the Postgres single-statement `CTE` via `clock_timestamp()` at exact row insert/commit time (not `BEGIN`/`NOW()`), never backdated or offset on Node. Used both for persistence ordering / 6-hour retention pruning and `persistToReceiveMs` end-to-end SLA checks.
- **`sentAt` (WebSocket `'ball'` frame):** Server emit timestamp (`new Date().toISOString()`) stamped in `src/ws/hub.ts` right when a ball frame is dispatched to WebSocket clients (`deliverBallLocally` for live broadcasts, `replayAndFlush` for `?since=` catch-ups).
- **`serverTime` (WebSocket `'connected'` frame):** Server wall-clock timestamp at WS connection establishment; used by `scripts/loadtest.ts` via round-trip halving to estimate client-vs-server clock offset (`estimatedOffsetMs`) and report unclamped negative counts accurately.
- **`commitToBroadcastMs` (`/api/metrics`):** Server-side `performance.now()` delta from Postgres CTE commit return to completion of synchronous WebSocket dispatch (`deliverBallLocally`), isolated from cross-continent network transit and clock skew.

---

## 4. Dedicated Advisory Lock & Single-Leader Simulator (`src/engine/simulator.ts`)

- PostgreSQL session advisory locks (`pg_try_advisory_lock`) require a persistent session, which Supavisor Transaction Mode (`:6543`) breaks and shared `pg.Pool` queries cannot guarantee across pool checkouts.
- `MatchSimulator` opens **one dedicated `pg.Client`** on Supavisor Session Mode (`:5432`) and hashes `(nodeEnv, schema)` + `matchId` into `(namespaceKey, resourceKey)` (`src/db/advisoryLock.ts`) so test schemas (`krikbuzz_test`) never contend with `krikbuzz_dev` or production `public`.
- If that lock socket emits `error` or `end` (verified via `pg_terminate_backend(pid)` drill), ticking stops immediately, leader state clears, and retry loop runs every 3 s without crashing or duplicating `seq`.
- **Single-round-trip hot path:** After warming `LeaderMatchState` (scoreboard, cycle deliveries, next delivery `preparedNext`) once on lock acquisition, each scheduled tick/step executes **one autocommit Postgres CTE** (`WITH updated_match AS (UPDATE matches ... WHERE id = $1 AND last_seq = ... AND current_cycle = ...) INSERT INTO balls ... created_at = clock_timestamp()`). Persist-before-broadcast holds (CTE commits atomically in Postgres before `wsHub.broadcastBall`), while prediction settlement (`settleCompletedOvers`), AI commentary (`dispatchCommentaryForBall`), and 6-hour pruning run completely off the critical path.

---

## 5. Anti-Hallucination, Code-Computed Insights & Reliability (`src/ai/`, `src/engine/insights.ts`, `src/middleware/loadShed.ts`)

- **Dual-provider split & isolated moderation fast lane (`src/ai/llm.ts`, `src/routes/chat.ts`):**
  - Gemini (`gemini-3.5-flash-lite`) handles 25-ball commentary batches (`role: 'batch'`) via its RPM-paced `ProviderRunner`, while Groq (`openai/gpt-oss-20b`) handles Ask (`role: 'interactive'`) with cross-provider fallback, `429` cooldown circuit-breakers, and full deterministic non-AI fallbacks.
  - Chat runs `chatRateLimiter` (5 attempts per 10 s per user) **before** `moderateChatMessage()`, ensuring the 6th sequential attempt reliably triggers `429` even when moderation runs async checks.
  - **Fail-Closed Moderation:** Local multilingual EN/HI/TE blocklist (`isBlocklistedText`) rejects known abuse immediately with `422`. Already-verified benign verdicts hit an in-memory cache (`201`). Otherwise `moderateChatMessage()` isolates `<untrusted_chat_message>` XML data and calls `completeModeration()` on the isolated fast lane (zero RPM queue wait, `<= 1.8 s` timeout, concurrency cap `4`, Groq `<= 40%` budget cap yielding to Ask). **Security guarantee:** if AI moderation is unconfigured, saturated, timed out, or unparseable, it returns `unavailable: true` (`503 Retry-After: 5`) — outages never turn chat into an unrestricted channel.
- **Multi-Instance Redis Architecture (`src/ws/pubsub.ts` & `src/middleware/rateLimit.ts`):**
  - When `REDIS_URL` is configured, `createRedisBroadcastBus()` connects resilient `pubClient` + `subClient` instances (`reconnectStrategy`, `isHealthy()` tracking, non-blocking `close()` timeout safety).
  - Ball & match events are broadcast locally in sub-millisecond time while stamped `originId` messages fan out over Redis channel `krikbuzz:broadcast` to peer instances (whose hubs detect any dropped `seq > lastSentSeq + 1` and self-heal from Postgres).
  - Auth login, chat (`5/10 s`), and reaction rate limiters share fixed-window counters (`INCR`/`PEXPIRE`/`PTTL`) via `DistributedRateStore`, falling back automatically to per-process memory limiters if Redis disconnects.
  - **PostgreSQL always remains the durable source of truth**; Redis accelerates multi-node WS fan-out and rate coordination.
- **Hosting Caveat (Free vs Always-On):** Render's `plan: free` spins down idle instances after ~15 minutes unless externally pinged (`/api/health`) or upgraded to an always-on plan (`plan: starter` in `render.yaml`).
- **Ask & Summary grounding:** LLM never generates SQL; it picks from 8 Zod schemas (`askIntentSchema`), server computes `facts` from `deriveMatchScoreboard()`, unanswerable questions return explicit refusals, and `verifyNumericGrounding()` ensures every numeric literal in LLM phrasing exists in `facts` (verified across 30 factual/unanswerable/injection questions and G2 summaries).
- **Code-computed win probability (`src/engine/insights.ts`):** Documented `logistic-t20-v1` sigmoid formula over CRR/RRR, wickets, and balls remaining; Key Moments are extracted deterministically from stored balls.
- **Live-feed-first load shedding & telemetry (`src/middleware/loadShed.ts`, `src/routes/metrics.ts`):** Admin-only `/api/metrics` exposes live WS connections, `commitToBroadcastMs` and end-to-end `broadcastLatencyMs` (`p50/p95/max`), `llmProviders` / `commentaryStats` / `llmQueueDepth`, and `monitorEventLoopDelay` lag. When event-loop p95 lag exceeds threshold (`250 ms`), non-critical endpoints (`/ask`, `/summary`, `POST /chat`, `POST /reactions`) return `503 Retry-After: 2`, leaving `/api/health`, `/api/matches`, `/api/matches/:id/balls`, and `/ws` completely protected.

---

## 6. Key Trade-Offs

| Decision | Chosen Approach | Alternative | Why |
| :--- | :--- | :--- | :--- |
| **Pure derived scoreboard** | Derive runs, CRR, FoW, partnerships, shot zones in `deriveMatchScoreboard()` | Maintain mutable counter columns in Postgres | Eliminates score drift on retries/replays and shares one source of truth between API and UI. |
| **Supabase Session Pooler `:5432`** | `pg.Pool(max: 8)` + 1 dedicated `pg.Client` | Transaction pooler `:6543` or IPv6 direct | Render free instances lack outbound IPv6, and `:6543` drops session advisory locks. |
| **Optional G1 Redis Pub/Sub** | In-process bus when `REDIS_URL` unset; Redis Pub/Sub with `originId` dedupe when set | Mandatory external Redis for single-node free tier | Zero extra network hop on single-instance Render Free, while supporting multi-node horizontal WS fan-out via `REDIS_URL`. |
| **25-ball batched commentary cache** | Gemini 25-ball batch -> `ai_commentary_cache` + template fallback | 1 live LLM call per ball | 1 ball / 2.5 s (~34,560 balls/day) exceeds free-tier RPD limits and risks blocking the feed. |

---

## 7. Measured Baseline & What Breaks First at 100,000 Concurrent Fans

### Measured Baselines (50 WS Clients + Live Server `/api/metrics`)
- **Calibrated Live Render 50-client WS loadtest (`12 s`, `scripts/loadtest.ts` vs `wss://krikbuzz-live-yaj1.onrender.com/ws?matchId=demo`):**
  - `50/50` connected (`clockSync`: `minRtt=441 ms`, `medianRtt=547 ms`, `estimatedOffset=138 ms`), `6` live balls (`seq 14631..14636`, `300` client deliveries), `0` missing, `0` duplicates, `0` seq gaps.
  - `persistToReceiveMs` (`0` negative / `0` clamped): `p50=246 ms`, `p95=581 ms`, `max=945 ms` (within the `< 1 s` target even across Render ↔ Supabase Mumbai ↔ remote client).
  - `sentToReceiveMs` (`0` negative / `0` clamped): `p50=209 ms`, `p95=259 ms`, `max=610 ms`; `fanoutSpreadMs`: `p50=3 ms`, `p95=14 ms`, `max=407 ms`.
- **Live Render Server Footprint (`/api/metrics` over `91` samples):** `109 MB` RSS memory, `0 ms` event-loop p95 lag, `commitToBroadcastMs` `p50=0.57 ms / p95=0.98 ms / max=2.73 ms`, `broadcastLatencyMs` `p50=34 ms / p95=37 ms / max=53 ms`.
- **Localhost 50-client spread baseline (`127.0.0.1`):** `50/50` connected, `0` missing/dups/gaps, local WS fan-out spread `p50=1 ms / p95=7 ms / max=12 ms`.

### Bottleneck Analysis at 100,000 Concurrent Fans
At `100,000` concurrent WebSocket fans on one Render Free Node.js instance (`512 MB` RAM), **three bottlenecks hit in order**:
1. **Memory & OS File Descriptors (~2,000x measured socket count):** Even at ~`25–40 KB` per TLS/WS socket (`ws` + Node TCP buffers), `100,000` connections require **`~2.5–4.0 GB` RAM**, exceeding Render's `512 MB` limit (`109 MB` already baseline before fan TLS buffers) and hitting Linux `ulimit -n` file descriptor ceilings long before reaching 100k.
2. **Single-Event-Loop Fan-Out Latency:** Fanning one delivery sequentially in Node (`~7–14 ms` measured `p95` spread for `50` sockets ≈ `~0.14–0.28 ms/socket` of JSON/WS framing and socket writes) scales linearly to **`~14–28 s`** across `100,000` connections, breaching the `< 1 s` realtime SLA (`p95 > 1000 ms`) and tripping event-loop load shedding (`250 ms` p95 lag threshold).
3. **Database Replay Storm on Reconnect:** If a mobile carrier drop causes `100,000` clients to reconnect simultaneously with `?since=N`, `100,000` parallel `SELECT * FROM balls` queries overwhelm our `pg.Pool(max: 8)` and Supabase Free connection limits immediately.

### Exact Architectural Fix for 100,000 Fans
1. **Stateless WS Edge Shards + G1 Redis Pub/Sub (implemented behind `REDIS_URL` in `src/ws/pubsub.ts`):** Keep **one** advisory-locked simulator writer publishing each ball once (`~300 bytes`), and scale `20–50` stateless WS gateway instances (~`2,000–5,000` sockets/node), pre-serializing `{ type: 'ball', ... }` JSON once per ball.
2. **Redis Ring Buffer for `?since=` Replay:** Store the last `500` deliveries per match in a Redis Sorted Set/Stream so `99%` of reconnect catch-ups resolve in `< 2 ms` from RAM with **zero Postgres queries**, touching Postgres read replicas only for deep history.
3. **Distributed Rate Limits & Read Caching:** Move sliding-window limiters (`login`, `chat`, `reactions`) to Redis atomic `INCR`/`EXPIRE` and front `GET /api/matches` + `leaderboard` with `1–2 s` CDN/Redis micro-caching.
