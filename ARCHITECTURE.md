# Krikbuzz Live — Architecture

## 1. System Architecture

```mermaid
flowchart LR
  User["Mobile / Desktop Browser (React 19 + Vite + Tailwind v4)"]
  Monitor["Uptime Monitor (5-min GET /api/health)"]

  subgraph Render["Single Render Web Service (Node + Express 5 + ws)"]
    HTTP["Express 5 REST API (/api/*) + Static SPA (web/dist)"]
    WS["WebSocket Hub (/ws: buffer + DB replay + dedupe + ping/pong)"]
    Sim["Single-Leader Simulator (2.5 s tick + serialized admin steps)"]
    AI["AI Layer (llm.ts: Gemini batch commentary, Groq mod & Ask)"]
    PubSub["Optional Redis Pub/Sub Fan-out (REDIS_URL, Phase 7 G1)"]
  end

  subgraph Supabase["Supabase PostgreSQL (Supavisor Session Pooler :5432)"]
    Pool["pg.Pool (max 8, isolated schema search_path)"]
    AdvLock["Dedicated pg.Client (pg_try_advisory_lock(ns, match))"]
  end

  Gemini["Google Gemini API (gemini-3.5-flash-lite)"]
  Groq["Groq API (openai/gpt-oss-20b)"]

  Monitor --> HTTP
  User -->|REST + Bearer JWT| HTTP
  User <-->|WebSocket wss://| WS

  HTTP --> Pool
  Sim -->|Persist-first BEGIN..COMMIT| Pool
  Sim -.->|Session Lock Only| AdvLock
  Sim -->|After COMMIT| WS
  Sim -->|Non-blocking async| AI
  WS --> Pool
  AI -->|25-ball batches + cache| Gemini
  AI -->|Moderation + Query Picker| Groq
  WS <-->|Optional cross-instance| PubSub
```

---

## 2. Data Model & Schema Isolation

All tables live inside the active PostgreSQL schema (`public` in Render production, `krikbuzz_dev` in local development, `krikbuzz_test` in automated tests via startup `options: -c search_path=<schema>`):

- **`users`**: `id`, `email` (unique), `password_hash` (`bcrypt`), `name`, `role` (`'fan' | 'admin'`). Signup hardcodes `'fan'`.
- **`matches`**: `id` (`'demo'`), `title`, `team_a`, `team_b`, `status`, `current_cycle`, `current_script_id`, `last_seq` (monotonic watermark surviving 6-hour `balls` retention pruning).
- **`balls`**: `id`, `match_id`, `seq` (`UNIQUE (match_id, seq)`), `cycle`, `innings`, `over_num` (1-based), `delivery_in_over`, `runs_off_bat`, `extras_type`, `extras_runs`, `is_wicket`, `wicket_kind`, `dismissed_batter`, `striker`, `non_striker`, `bowler`, `script_id`, `ball_key`, `commentary`, `created_at`.
- **`predictions`**: `id`, `user_id`, `match_id`, `cycle`, `innings`, `over_num`, `bucket` (`'0-5' | '6-10' | '11+'`), `points`, `settled_at`, `UNIQUE (user_id, match_id, cycle, innings, over_num)`.
- **`leaderboard_scores`**: `(match_id, user_id)` primary key storing `total_points`, `predictions_count`, `exact_hits`. Preserved permanently when `demo` rows in `balls` older than 6 hours are pruned.
- **`chat_messages`**: `id`, `match_id`, `user_id`, `user_name`, `text`, `created_at`.
- **`ai_commentary_cache`**: `(script_id, ball_key)` primary key storing pre-generated AI commentary lines so script loops never repeat LLM calls.

---

## 3. How Gap-Free Replay & Reconnect Works (`src/ws/hub.ts` & `web/src/lib/wsClient.ts`)

If a client opens `/ws` and the server queries Postgres *before* subscribing it to live broadcasts, any ball bowled while the DB query is in flight would be permanently missed. Conversely, subscribing *before* querying without tracking sequence numbers would deliver duplicates.

**Race-free buffer + replay + dedupe protocol:**
1. On WebSocket upgrade (`src/ws/hub.ts`), the server immediately registers `ClientEntry` in the match room with `buffering = true` and `buffer = []`.
2. Any live ball broadcast during replay is pushed into `entry.buffer` rather than written directly to the socket.
3. The server queries Postgres:
   - If `?since=<seq>` is provided (e.g. reconnects or `?since=0` in tests): `WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`.
   - If `since` is omitted (fresh browser tab): replays **current cycle only** (`WHERE match_id = $1 AND cycle = $current_cycle ORDER BY seq ASC`) so initial load stays fast even after hours of simulation.
4. Once all replayed rows are written and `maxReplayedSeq` is recorded, Node's single-threaded event loop drains `entry.buffer` **synchronously**: any buffered frame with `seq <= maxReplayedSeq` is skipped as a duplicate, the remainder are sent in order, and `entry.buffering` flips to `false`.
5. **Slow consumers & dead sockets:** Every send checks `ws.bufferedAmount > 128 KB` and terminates slow sockets; a 25 s `ping`/`pong` heartbeat terminates half-open dead sockets.
6. **Client (`web/src/lib/wsClient.ts`):** Tracks `lastSeq`, **never sends `since=0`** on initial connect, and reconnects using exponential backoff (`500 ms * 2^attempt`, capped at `15 s`) plus random jitter (`0–400 ms`), passing `?since=<lastSeq>` whenever `lastSeq > 0`.

---

## 4. Dedicated Advisory Lock & Single-Leader Simulator (`src/engine/simulator.ts`)

- PostgreSQL session advisory locks (`pg_try_advisory_lock`) require a **persistent session**, which breaks on Supavisor Transaction Mode (`:6543`) and cannot be held safely on a shared `pg.Pool` query.
- `MatchSimulator` therefore opens **one dedicated `pg.Client`** on Supavisor Session Mode (`:5432`).
- Because Postgres advisory locks are **database-wide** (not schema-scoped), `src/db/advisoryLock.ts` hashes `(nodeEnv, schema)` + `matchId` into a two-part `(int4, int4)` lock key (`pg_try_advisory_lock($1::int4, $2::int4)`). Local tests (`test:krikbuzz_test`) can never contend with dev (`runtime:krikbuzz_dev`) or production (`runtime:public`).
- If the lock is busy during a rolling Render redeploy, the new instance serves HTTP/WS immediately and retries lock acquisition every `3 s` until the old instance releases it on `SIGTERM`.
- If the dedicated connection emits `error` or `end`, the 2.5 s timer stops immediately and re-acquisition starts.
- Both scheduled ticks and admin `POST /api/matches/:id/simulate` steps share an internal serialized promise chain (`enqueue`), guaranteeing `seq` never collides.

---

## 5. Anti-Hallucination & AI Quota Design (`src/ai/`)

- **Dual-provider split & graceful fallback (`src/ai/llm.ts`):**
  - **Gemini (`gemini-3.5-flash-lite`)** handles 25-ball commentary pre-generation batches (`src/ai/commentary.ts`), cached by `(script_id, ball_key)` in `ai_commentary_cache` + `src/ai/seedCommentary.json`.
  - **Groq (`openai/gpt-oss-20b`)** is reserved for low-latency interactive **Chat Moderation** (`src/ai/moderation.ts`) and **Ask the Match** (`src/ai/ask.ts`), with cross-provider fallback, `429` cooldown circuit-breakers, and full non-AI fallbacks (template commentary, multilingual word-boundary blocklist, deterministic Ask parser) if keys are missing or quotas are exhausted.
- **Ask the Match grounding (`src/ai/ask.ts`):**
  1. The LLM never sees raw SQL or writes queries; it selects strictly from 8 Zod-validated typed intents (`get_score`, `get_top_scorer`, `get_best_bowler`, `get_batter_stats`, `get_over_summary`, `get_run_rate`, `get_required_rate`, `unsupported`).
  2. Server code executes the pure function on `deriveMatchScoreboard(...)` and computes every number (`runs`, `wickets`, `overs`, `runRate`, `requiredRunRate`).
  3. Unanswerable questions (e.g., 2nd-innings required rate during 1st innings, unbowled overs, off-topic weather/ticket questions) return explicit non-answer templates.
  4. If the LLM phrases the final sentence, `verifyNumericGrounding()` extracts every integer/decimal from the LLM output and verifies it exists in the computed `facts` JSON; any invented number triggers an automatic fallback to the server template.
- **Prompt injection & XSS defense:** Untrusted chat/Ask inputs are `<`/`>`-escaped inside `<untrusted_chat_message>` / `<user_question>` XML delimiters with explicit data-only instructions, and React renders all text purely as text nodes (no `dangerouslySetInnerHTML`).

---

## 6. Key Trade-Offs

| Decision | Chosen Approach | Alternative | Why |
| :--- | :--- | :--- | :--- |
| **Pure derived scoreboard** | Derive score, CRR, RRR, batters, bowlers in `deriveMatchScoreboard()` from `balls[]` | Maintain mutable `score` / `batter_stats` counters in Postgres | Eliminates state-drift bugs across retries/replays and shares one source of truth between backend and React frontend. |
| **Supabase Session Pooler `:5432`** | `pg.Pool(max: 8)` + 1 dedicated `pg.Client` | Transaction pooler `:6543` or direct IPv6 `:5432` | Render free instances lack outbound IPv6, and `:6543` drops session-level advisory locks. |
| **In-memory rate limiters (Phases 1–6)** | Sliding window `Map` with stale-key pruning | Mandatory Redis on every request | Keeps free-tier single-service deployment simple without extra external roundtrips; Phase 7 G1 adds optional Redis pub/sub behind `REDIS_URL`. |
| **Bundled + batched commentary** | 25 balls per Gemini request + `ai_commentary_cache` | 1 LLM call per ball at runtime | Prevents 1 ball / 2.5 s (~34,560 balls/day) from exhausting free-tier RPD quotas and guarantees zero blocking of the ball feed. |

---

## 7. What Breaks First at 100,000 Concurrent Fans — and How to Fix It

At **100,000 concurrent WebSocket fans**, **single-process Socket/Event-Loop fan-out and Render 512 MB RAM** break first:
1. **Memory & File Descriptors:** 100,000 TLS/WebSocket connections in one Node.js process consume ~2–4 GB of socket buffers + V8 state (exceeding Render's 512 MB limit and Linux per-process file descriptor limits) and saturate the single event loop calling `JSON.stringify` + `ws.send()` 100,000 times per ball (pushing delivery latency well over 1 second).
2. **Database Replay Storm on Reconnect:** If 100,000 clients drop during a blip and simultaneously reconnect with `?since=N`, 100,000 parallel `SELECT * FROM balls` queries immediately exhaust Supavisor's Postgres connection pool.

**The Fix:**
1. **Horizontal WebSocket Edge Shards + Pub/Sub (started in Phase 7 G1):** Run a single simulator leader publishing each persisted ball once to **Redis Pub/Sub / Streams** (or NATS/Kafka), fanning out across e.g. 20–50 stateless WebSocket gateway nodes (~2,000–5,000 sockets each), serializing the JSON frame **once per ball** before writing to sockets.
2. **Shared In-Memory / Redis Ring Buffer for Replay:** Cache the latest ~500 balls per live match in Redis (or each edge node's ring buffer) so 99% of `?since=` reconnects are served from memory with **zero Postgres hits**, falling back to Postgres read replicas only for cold/older `since` queries.
3. **Edge Rate-Limiting & Read Replicas:** Move HTTP rate limiters (`login`, `chat`) to Redis (`INCR` + `EXPIRE`), offload `GET /api/matches` / `leaderboard` to Redis-cached read replicas with short TTLs (`1–2 s`), and keep transactional prediction locks & settlements on the primary Postgres writer.
