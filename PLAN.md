# Krikbuzz Live — Implementation Plan

> Real-time T20 cricket match centre with deterministic scoring, persistent WebSocket replay, over predictions, moderated chat, and grounded AI commentary/Q&A.
> **Target stack:** TypeScript everywhere · Node + Express 5 + `ws` · React 19 + Vite 8 + Tailwind CSS v4 · Supabase Postgres · Vitest + Supertest · Single Render Web Service.

---

## 1. Verified Environment & Free-Tier Constraints

Checked against local environment and primary documentation (Dec 2026):
- **Local tools:** Node `v24.18.0`, npm `11.16.0`, git `2.55.0`. No local `psql`, `docker`, or `redis-server` installed.
- **npm versions verified:** `express@5.3.0`, `ws@8.23.4`, `pg@8.23.1`, `zod@4.6.7`, `@google/genai@3.12.0`, `groq-sdk@1.6.0`, `bcrypt@6.0.0`, `jsonwebtoken@9.0.3`, `vitest@5.1.2`, `supertest@7.3.2`, `react@19.3.1`, `vite@8.4.5`, `tailwindcss@4.3.5`.
- **Supabase Free Tier:** 500 MB DB limit, pauses after 7 days of inactivity, direct DB (`db.*.supabase.co:5432`) is IPv6-only. Render Free Web Services use IPv4 outbound, and Postgres session advisory locks (`pg_try_advisory_lock`) do **not** work over Supavisor Transaction Mode (`:6543`). Therefore:
  - Application pool uses **Supavisor Session Mode (`pooler.supabase.com:5432`)** with conservative pool sizing (`max: 8`).
  - The simulator leader holds its session advisory lock on **one dedicated `pg.Client` connection** (never a borrowed pool query).
- **Render Free Tier:** 512 MB RAM, <1 shared CPU, 750 free hours/month, spins down after 15 minutes with zero inbound HTTP/WS traffic. An external monitor pinging `GET /api/health` every 5 minutes keeps Render and Supabase awake.

### Verified LLM Models & Rate Limits (2026 Docs)

1. **Batch Commentary Provider — Google Gemini (`@google/genai`)**
   - **Chosen model:** `gemini-3.5-flash-lite` (overrideable via `GEMINI_MODEL`). Verified Free Tier pricing: `Free of charge` input & output, 1M input / 65K output token context. *(Note: `gemini-4-neon` is paid-only; `gemini-2.5-flash-lite` is restricted for new projects.)*
   - **Verified Rate-Limit Policy:** Per [Gemini API Rate Limits](https://ai.google.dev/gemini-api/docs/rate-limits), [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite), and [Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing), limits are enforced per project across RPM, TPM (input), and RPD (resetting midnight Pacific Time). Google does not publish static RPM/RPD numbers for text models in the public table because quotas vary per project and must be checked live in the [Google AI Studio Rate Limits Dashboard](https://aistudio.google.com/rate-limit).
   - **Quota strategy:** Pre-generate commentary in **batches of 25 balls per request** (`~192` batch requests across 20 scripts × ~240 balls), persist to `ai_commentary_cache` (and ship pre-seeded cache rows), and throttle via `llm.ts` (`GEMINI_RPM` default `10`, configurable) so live loops spend zero commentary calls.

2. **Interactive Moderation & Ask Provider — Groq (`groq-sdk`)**
   - **Chosen model:** `openai/gpt-oss-20b` (Groq Production model: ~1,000 tokens/s, 131,072 context, 65,536 max completion tokens).
   - **Verified Free Plan Limits** ([Groq Rate Limits](https://console.groq.com/docs/rate-limits), [Groq Supported Models](https://console.groq.com/docs/models)):
     - **RPM:** `10` requests/min
     - **RPD:** `100` requests/day
     - **TPM:** `8,000` tokens/min (combined input + output; cached tokens excluded)
     - **TPD:** `200,000` tokens/day
     - *(Note: `openai/gpt-oss-safeguard-20b` Free Plan is tighter at `3 RPM / 100 RPD / 2K TPM / 200K TPD`; `llama-3.1-8b-instant` and `llama-3.3-70b-versatile` are listed under Enterprise/Contact Sales on the current production table.)*
   - **Quota strategy:** Reserve Groq strictly for realtime **Moderation** and **Ask the Match**. Pre-filter obvious abuse and cache repeated moderation checks in-memory so clean chat repeats don't burn RPD, keep Ask query-selection prompts compact (<400 tokens) well under `8,000 TPM`, and fail over cleanly to Gemini (if available) or deterministic blocklist / query-parser fallbacks on `429`/timeout.

---

## 2. Folder Structure

```text
krikbuzz-live/
├── .env.example                    # Safe environment variable template
├── .gitignore                      # Includes .env, node_modules, dist, web/dist, coverage
├── package.json                    # Scripts: dev, build, start, test, typecheck, loadtest
├── tsconfig.json                   # Backend TypeScript config -> dist/
├── vitest.config.ts                # Vitest config enforcing NODE_ENV=test & test DB guard
├── PLAN.md                         # This plan
├── README.md                       # Setup, test logins, honest feature status, AI usage log
├── ARCHITECTURE.md                 # Mermaid diagram, data model, trade-offs, replay, grounding, 100k analysis
├── WALKTHROUGH.md                  # 20 interview Q&As referencing exact files & lines
├── src/
│   ├── index.ts                    # Entrypoint: HTTP server + Express + WS hub + simulator leader + graceful shutdown
│   ├── app.ts                      # Express app factory (exported for Supertest without binding port)
│   ├── config.ts                   # Zod-validated env config and runtime constants
│   ├── db/
│   │   ├── pool.ts                 # `pg` Pool (Session Pooler + schema search_path support) + dedicated Client factory
│   │   ├── schema.sql              # Idempotent DDL for all tables and indexes
│   │   ├── migrate.ts              # Runs schema.sql safely on startup / CLI
│   │   ├── seed.ts                 # Seeds admin + fan accounts, demo match, and commentary cache
│   │   └── testGuard.ts            # Refuses test runs if DB points to production or lacks separate test schema/DB
│   ├── middleware/
│   │   ├── auth.ts                 # Bearer JWT verification + requireAuth + requireRole('admin' | 'fan')
│   │   ├── rateLimit.ts            # Sliding-window limiters (login brute-force, chat 5 msgs / 10 s)
│   │   └── error.ts                # Structured JSON error mapper (400/401/403/404/409/422/429/500)
│   ├── routes/
│   │   ├── health.ts               # GET /api/health
│   │   ├── auth.ts                 # POST /api/auth/signup, POST /api/auth/login
│   │   ├── matches.ts              # GET /api/matches, GET /api/matches/:id, GET /api/matches/:id/balls, POST /api/matches/:id/simulate
│   │   ├── predictions.ts          # POST /api/matches/:id/predictions, GET /api/matches/:id/leaderboard, GET /api/matches/:id/predictions
│   │   ├── chat.ts                 # GET /api/matches/:id/chat, POST /api/matches/:id/chat
│   │   └── ask.ts                  # POST /api/matches/:id/ask
│   ├── engine/
│   │   ├── types.ts                # Shared cricket domain & API contract types
│   │   ├── scoring.ts              # Pure deterministic scoreboard derivation from balls[]
│   │   ├── scripts.ts              # ~20 seeded deterministic T20 scripts (chases, collapses, full 20 overs)
│   │   ├── simulator.ts            # Dedicated-connection advisory lock leader, 2.5 s loop, serialized step queue, 6 h pruning
│   │   └── predictions.ts          # Transactional over-lock validation, bucket points (10/3/0), idempotent settlement
│   ├── ws/
│   │   └── hub.ts                  # `ws` server (/ws): per-match subscriptions, buffer+replay+dedup, ping/pong, slow-socket drop
│   └── ai/
│       ├── llm.ts                  # Unified Groq/Gemini client: provider routing, timeout, retry, RPM queue, fallback
│       ├── commentary.ts           # Batch-of-25 AI pre-generation + DB cache lookup + async WS broadcast (never blocks feed)
│       ├── moderation.ts           # Hindi/Telugu/English Latin-script moderation + blocklist fallback + prompt-injection isolation
│       ├── ask.ts                  # Typed query selector -> server execution -> numeric grounding check -> template fallback
│       └── summary.ts              # (Phase 7 G2) Grounded innings summary with 3 highlights
├── web/
│   ├── package.json
│   ├── vite.config.ts              # Proxies /api and /ws in dev; outputs to web/dist
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── App.tsx
│       ├── index.css               # Tailwind CSS v4 (@import "tailwindcss";) + focus-visible styles
│       ├── lib/
│       │   ├── api.ts              # Typed REST client with JWT storage
│       │   └── wsClient.ts         # Auto-reconnect (exp backoff + jitter); sends ?since=<lastSeq> only when lastSeq > 0 (never since=0)
│       ├── components/
│       │   ├── Scoreboard.tsx      # aria-live="polite" score header, batters, bowler, CRR/RRR, reconnecting banner
│       │   ├── BallFeed.tsx        # Ball feed; attaches async commentary by seq
│       │   ├── PredictionPanel.tsx # Shows open over, lock state, 0-5 / 6-10 / 11+ controls
│       │   ├── LeaderboardPanel.tsx
│       │   ├── ChatPanel.tsx       # Plain-text message list, 422/429 feedback
│       │   └── AskPanel.tsx        # Grounded Q&A panel
│       └── pages/
│           ├── LoginPage.tsx
│           ├── MatchesPage.tsx
│           └── MatchCentrePage.tsx
├── tests/
│   ├── dbGuard.test.ts             # Verifies test suite refuses production DB/schema
│   ├── scoring.test.ts             # Extras, strike rotation, over change, 10 wickets, 20 overs, target chase
│   ├── predictions.test.ts         # Over lock, 10/3/0 points, idempotent settlement
│   ├── ask.test.ts                 # Typed query picker, numeric grounding rejection, unanswerable queries
│   ├── moderation.test.ts          # Hindi/Telugu/English Latin blocklist & injection isolation
│   ├── auth.contract.test.ts       # Signup ignores role, login 400/401/429, admin-only 403
│   ├── api.contract.test.ts        # Exact paths, fields, 400/401/403/409/422/429 across all endpoints
│   └── ws.reconnect.test.ts        # 30 s disconnect + reconnect with ?since= asserts 0 gaps & 0 duplicates
└── scripts/
    ├── pregenerate-commentary.ts   # Pre-generates AI commentary in batches of 25 balls per request into DB/seed JSON
    └── loadtest.ts                 # 50 WS clients vs live URL: missing balls, p95 & max delivery delay
```

---

## 3. Data Model (PostgreSQL / Supabase)

`seq` uses `INTEGER` (`INT4`, max ~2.14B) so `node-postgres` returns native JS `number` values without `int8` string conversion bugs.

1. **`users`**
   - `id SERIAL PRIMARY KEY`
   - `email TEXT UNIQUE NOT NULL`
   - `password_hash TEXT NOT NULL` (bcrypt)
   - `name TEXT NOT NULL`
   - `role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin'))`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

2. **`matches`**
   - `id TEXT PRIMARY KEY` (e.g., `'demo'`)
   - `title TEXT NOT NULL`
   - `team_a TEXT NOT NULL`
   - `team_b TEXT NOT NULL`
   - `status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'completed'))` *(no pause state — demo always stays live)*
   - `current_cycle INTEGER NOT NULL DEFAULT 1`
   - `current_script_id TEXT NOT NULL`
   - `last_seq INTEGER NOT NULL DEFAULT 0` (monotonic watermark surviving 6 h `balls` pruning)
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

3. **`balls`**
   - `id SERIAL PRIMARY KEY`
   - `match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE`
   - `seq INTEGER NOT NULL` — **`UNIQUE (match_id, seq)`**
   - `cycle INTEGER NOT NULL`
   - `innings SMALLINT NOT NULL CHECK (innings IN (1, 2))`
   - `over_num SMALLINT NOT NULL CHECK (over_num BETWEEN 1 AND 20)` (1-based)
   - `delivery_in_over SMALLINT NOT NULL CHECK (delivery_in_over >= 1)`
   - `runs_off_bat SMALLINT NOT NULL CHECK (runs_off_bat BETWEEN 0 AND 6)`
   - `extras_type TEXT NOT NULL DEFAULT 'none' CHECK (extras_type IN ('none', 'wide', 'noball', 'bye', 'legbye'))`
   - `extras_runs SMALLINT NOT NULL DEFAULT 0 CHECK (extras_runs >= 0)`
   - `is_wicket BOOLEAN NOT NULL DEFAULT FALSE`
   - `wicket_kind TEXT` (nullable)
   - `dismissed_batter TEXT` (nullable)
   - `striker TEXT NOT NULL`
   - `non_striker TEXT NOT NULL`
   - `bowler TEXT NOT NULL`
   - `script_id TEXT NOT NULL`
   - `ball_key TEXT NOT NULL` (`'1:14:3'` = `innings:over_num:delivery_in_over`)
   - `commentary TEXT` (nullable)
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - **Indexes:** `(match_id, seq ASC)`, `(match_id, cycle, innings, over_num)`, `(created_at)` for 6 h pruning.

4. **`predictions`**
   - `id SERIAL PRIMARY KEY`
   - `user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE`
   - `cycle INTEGER NOT NULL`
   - `innings SMALLINT NOT NULL CHECK (innings IN (1, 2))`
   - `over_num SMALLINT NOT NULL CHECK (over_num BETWEEN 1 AND 20)`
   - `bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+'))`
   - `points SMALLINT` (NULL until settled; 10 / 3 / 0)
   - `settled_at TIMESTAMPTZ`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - **Constraint:** `UNIQUE (user_id, match_id, cycle, innings, over_num)`

5. **`leaderboard_scores`** (preserved across 6 h `balls` pruning)
   - `match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE`
   - `user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `total_points INTEGER NOT NULL DEFAULT 0`
   - `predictions_count INTEGER NOT NULL DEFAULT 0`
   - `exact_hits INTEGER NOT NULL DEFAULT 0`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - **Constraint:** `PRIMARY KEY (match_id, user_id)`

6. **`chat_messages`**
   - `id SERIAL PRIMARY KEY`
   - `match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE`
   - `user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `user_name TEXT NOT NULL`
   - `text TEXT NOT NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - **Index:** `(match_id, id DESC)`

7. **`ai_commentary_cache`**
   - `script_id TEXT NOT NULL`
   - `ball_key TEXT NOT NULL`
   - `commentary TEXT NOT NULL`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - **Constraint:** `PRIMARY KEY (script_id, ball_key)`

---

## 4. Contract, Simulator Leadership & Status Codes

- **Required Endpoints:**
  - `GET /api/health` → `{"status":"ok"}` (lightweight liveness check)
  - `GET /api/health/db` → `{"status":"ok","db":"ok"}` (runs `SELECT 1`, returns `503` if database fails)
  - `POST /api/auth/signup` `{email, password, name}` → `201` `{"token","user"}` (ignores `role`, always `'fan'`)
  - `POST /api/auth/login` `{email, password}` → `200` `{"token","user"}` (rate-limited `429`)
  - `GET /api/matches`, `GET /api/matches/:id` (UI snapshot), `GET /api/matches/:id/balls?since=<seq>` → `{"balls":[...]}`
  - `WebSocket /ws?matchId=<id>&since=<seq>` → `"type":"ball"` + integer `"seq"` (UI omits `since` on initial load and sends `?since=<lastSeq>` only when `lastSeq > 0`, never `since=0`)
  - `POST /api/matches/:id/predictions` `{innings, over, bucket}` (`"0-5" | "6-10" | "11+"`)
  - `GET /api/matches/:id/leaderboard`, `GET /api/matches/:id/predictions`
  - `POST /api/matches/:id/chat` `{text}`, `GET /api/matches/:id/chat`
  - `POST /api/matches/:id/ask` `{question}` → `{"answer":"..."}`
  - `POST /api/matches/:id/simulate` (admin only): `{ action?: "step" | "next_cycle", count?: number }` (default `step`, `count: 1`; **no pause**). Runs strictly through the **lock holder's serialized queue** so `seq` never collides with the 2.5 s timer.

- **Status Code Contract:**
  - `400` — Zod schema & input validation errors (e.g., invalid email, bad bucket, out-of-range over, malformed JSON)
  - `401` — Missing/invalid JWT or bad login credentials
  - `403` — Role forbidden (`fan` calling admin route)
  - `404` — Match not found
  - `409` — Over already locked or duplicate prediction
  - `422` — **Only** AI/blocklist chat moderation blocks
  - `429` — Rate limit exceeded (login or chat >5 msgs / 10 s)

- **Dedicated Advisory Lock Leader (Database-Wide Isolated):**
  - `SimulatorController` opens **one dedicated `pg.Client`** (outside the query pool) and calls `SELECT pg_try_advisory_lock($1::int4, $2::int4)`.
  - Because PostgreSQL advisory locks are **database-wide** (not per-schema), lock keys are deterministically derived from `(nodeEnv, schema)` + `matchId` (`src/db/advisoryLock.ts`), ensuring test suites on a separate schema inside the same Supabase Postgres DB can never contend with the live production simulator lock.
  - If lock fails (e.g., old Render instance still shutting down during redeploy), it logs and keeps retrying every `3 s` until acquired.
  - On dedicated connection `error` or `end`, it immediately stops the 2.5 s tick timer, clears leader status, and restarts the acquisition retry loop.
  - On `SIGTERM` / `SIGINT`, it stops the loop, unlocks, and closes the dedicated client cleanly for fast redeploy handoff.

- **6-Hour Demo Retention:**
  - Periodic cleanup deletes `demo` rows from `balls` where `created_at < NOW() - INTERVAL '6 hours'`, preserving `matches.last_seq` and all `predictions` / `leaderboard_scores`.

---

## 5. Phased Delivery Plan

### Phase 1 — Scaffold, Postgres Schema, Auth & Live Render Deploy
- Initialize git repo with `.gitignore` (`.env` ignored from commit #1), `.env.example`, backend TypeScript + Vite React Tailwind v4 frontend.
- Implement `config.ts`, `pool.ts` (Supavisor Session Mode + optional schema isolation), `testGuard.ts` (refuses tests against production DB/schema), `schema.sql`, `migrate.ts`, and `seed.ts` (admin + fan test logins + `demo` match).
- Implement `GET /api/health`, `POST /api/auth/signup`, `POST /api/auth/login`, JWT + role middleware, login rate-limiter, `400`/`401`/`403`/`429` error handling, Express static serving of `web/dist`, and initial `/ws` ping/pong heartbeat proof.
- Write `dbGuard.test.ts` and `auth.contract.test.ts`, deploy to Render + Supabase, configure 5-min uptime monitor on `/api/health`, and update `README.md` AI usage log.

### Phase 2 — Pure Scoring Engine, 20 T20 Scripts, Dedicated-Lock Simulator & Balls API
- Build pure `src/engine/scoring.ts` (wides, no-balls, byes, leg-byes, strike rotation, over rollovers `14.3`, legal-ball CRR/RRR, 10 wickets, 20 overs, target reached).
- Create ~20 deterministic seeded T20 scripts (`src/engine/scripts.ts`).
- Build `src/engine/simulator.ts` (dedicated `pg.Client` advisory lock with drop/re-acquire + rolling-redeploy retry, serialized queue for 2.5 s ticks + admin `simulate` steps, no pause, DB resume, 6 h pruning).
- Implement `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=<seq>`, `POST /api/matches/:id/simulate` (admin only).

### Phase 3 — WebSocket Replay Hub & Live Match UI
- Implement `src/ws/hub.ts` (per-match rooms, buffer-during-DB-replay + dedup, persist-before-broadcast, ping/pong heartbeats, slow-client `bufferedAmount` drop).
- Build `LoginPage`, `MatchesPage`, `MatchCentrePage`, `wsClient.ts` (exp backoff + jitter, never requests `since=0`), `Scoreboard.tsx` (`aria-live="polite"`), `BallFeed.tsx`, and loading/empty/error/reconnecting states at `360px+`.
- Verify with `ws.reconnect.test.ts` (30 s disconnect, reconnect with `since`, zero gaps/duplicates).

### Phase 4 — Over Predictions & Live Leaderboard
- Transactional over-lock validation (`409` locked/duplicate, `400` bad input), idempotent settlement (`10` / `3` / `0` points), `GET /api/matches/:id/leaderboard`, WS updates, `PredictionPanel.tsx`, `LeaderboardPanel.tsx`.
- Verify with `predictions.test.ts` and contract tests.

### Phase 5 — Realtime Chat, Multilingual Moderation & Dual-Provider AI
- Implement `src/ai/llm.ts` (Gemini for 25-ball batch commentary; Groq `openai/gpt-oss-20b` reserved for Moderation & Ask, with cross-provider & local fallbacks).
- Implement `src/ai/commentary.ts` + `scripts/pregenerate-commentary.ts` (batches of 25 balls per request stored in `ai_commentary_cache` and shipped as seed data; live balls broadcast `type: "ball"` first, then `type: "commentary"` keyed by `seq`).
- Implement `src/ai/moderation.ts` (Hindi/Telugu/English Latin-script blocklist + prompt-isolated LLM classifier → `422` only on abuse), `POST /api/matches/:id/chat` (5 msgs / 10 s → `429`), plain-text `ChatPanel.tsx`.
- Implement `src/ai/ask.ts` (typed query picker -> server execution -> numeric grounding check -> template fallback) + `AskPanel.tsx`.

### Phase 6 — Polish, Accessibility, Load Test & Deliverables
- Mobile (`360px`) & keyboard/focus/aria audit, `scripts/loadtest.ts` (50 WS clients vs live Render URL), `ARCHITECTURE.md`, `WALKTHROUGH.md`, final `README.md` (with 3-line <600-char description & AI usage log), git-history secret scan, incognito check.

### Phase 7 — Stretch Goals (Only after M1–M7 pass on live URL)
- **G1:** Redis pub/sub + single simulator leader proven across 2 local Node instances.
- **G2:** Innings summary with 3 code-computed, grounded highlights.
- **Bonus:** Offline scorecard PWA.

---

## 6. Key Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| **Advisory lock on pool vs dedicated connection** | Pool returns connection or Supavisor `:6543` drops session state, breaking single-leader invariant | Dedicated `pg.Client` on Supavisor Session Mode (`:5432`) solely for advisory lock; stop simulator immediately on drop and retry acquisition. |
| **Rolling redeploy overlap** | New Render instance fails lock once and exits or runs uncoordinated | New instance stays alive serving HTTP/WS and retries lock every 3 s until old instance releases on `SIGTERM`. |
| **Concurrent `simulate` vs 2.5 s timer** | Duplicate or colliding `seq` values | Route `POST /api/matches/:id/simulate` through the lock holder's serialized async queue + unique `(match_id, seq)` constraint. |
| **Tests hitting production DB** | Integration suite wipes live `demo` data or users | `testGuard.ts` refuses test execution unless `NODE_ENV=test` and DB/schema differs strictly from production. |
| **Groq `100 RPD / 8K TPM` & Gemini Free Tier caps** | Quota exhaustion degrades chat/Ask/commentary | Pre-generate commentary in 25-ball batches on Gemini (`gemini-3.5-flash-lite`), reserve Groq (`openai/gpt-oss-20b`) for Moderation/Ask with LRU/blocklist pre-filter and compact prompts. |
| **Express 5 / Zod 4 / Tailwind 4 breaking syntax** | `app.get('*')` crashes Express 5; old Zod error fields fail TS | Use Express 5 `/{*splat}` SPA fallback, Zod v4 `error` API, `@tailwindcss/vite`, and `app.set('trust proxy', 1)`. |
| **Native `bcrypt` compilation across OSes** | Build failure if prebuild missing on Windows or Render | Verify `npm ci && npm run build` early in Phase 1. |
