# Krikbuzz Live

Krikbuzz Live is a real-time T20 cricket match centre built with TypeScript, Express 5, WebSockets (`ws`), React 19, and PostgreSQL.
It combines a pure deterministic cricket scoring engine, gap-free WebSocket delivery & replay (`?since=`) with explicit replay-gap detection, transactional over predictions, fail-closed multilingual-moderated chat, and grounded AI commentary & match Q&A.

- **API Spec:** [openapi.yaml](openapi.yaml) · **CI:** [.github/workflows/ci.yml](.github/workflows/ci.yml)
- **Docs:** [PLAN.md](PLAN.md) · [AUDIT.md](AUDIT.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [STUDY_GUIDE.md](STUDY_GUIDE.md) · [WALKTHROUGH.md](WALKTHROUGH.md) · [PROGRESS.md](PROGRESS.md) · [TOMORROW.md](TOMORROW.md)

---

## Features
- **M1 Auth & Roles:** Bcrypt cost-10 password hashing, JWT Bearer auth, signup hardcoded to `fan`, server-enforced `requireRole('admin')` on `/simulate` and `/metrics`, login rate limiting (`429`), strict input validation (`400`).
- **M2 Live Scoring Engine & Always-Live Simulator:** Pure deterministic `deriveMatchScoreboard()` (`src/engine/scoring.ts`), 20 seeded T20 scripts, dedicated `pg.Client` advisory lock (`advisoryLock.ts`) with keepalive & auto-recovery, single-round-trip Postgres CTE persistence (`2.5 s` cadence), durable Postgres `balls` history (automatic deletion disabled by default unless `DEMO_RETENTION_HOURS > 0`).
- **M3 Realtime WebSocket & Gap-Free Replay:** Buffer-before-replay + synchronous dedupe, `?since=<seq>` replay, explicit server/client `replay_gap` detection & HTTP recovery, ping/pong heartbeats, `128 KB` send-buffer backpressure eviction, WebSocket `Origin` validation (`403`), and exponential backoff + jitter reconnect.
- **M4 Predictions & Leaderboard:** Transactional over lock (`409` on 1st ball, `409` on duplicate/modification), idempotent `10/3/0` bucket scoring, leaderboard with accuracy %, streaks, and Fan of the Over badge.
- **M5 Moderated Chat:** Realtime match chat, 5 attempts / 10 s enforced *before* moderation (`429`, distributed via Redis when configured), EN/HI/TE Latin & Devanagari/Telugu blocklist (`422`), isolated fast-lane AI moderation failing closed (`503 Retry-After`) on outage so moderation outages never open an unrestricted chat bypass, XML prompt isolation, React plain-text XSS safety.
- **M6 Grounded AI Commentary & Ask:** Async non-blocking `type: "commentary"` batches (25 balls/request + lookahead + varied single-ball templates) and Ask the Match typed query routing (`get_score`, `get_top_scorer`, `get_best_bowler`, `get_batter_stats`, `get_over_summary` incl. `"previous over"`, `get_run_rate`, `get_required_rate`) with numeric grounding verification and strict off-topic refusal.
- **M7 Accessible Mobile-First UI:** React 19 + Tailwind v4 (`360 px+`), Dark & Light themes, loading/empty/error/offline/reconnecting states, `aria-live` scoreboard, keyboard tab navigation, full scorecards, charts, insights, and ball emoji reactions.
- **G1 / G2 / Bonus:** Optional `REDIS_URL` Pub/Sub multi-instance WS fan-out & distributed rate limiting (with graceful disconnect fallback), grounded 3-highlight AI innings summary, PWA offline service worker, in-tab wicket alerts, and Web Speech Voice Ask.

---

## Technology Stack
- **Backend:** TypeScript, Node.js >= 22, Express 5, `ws`, Zod v4, `bcrypt`, `jsonwebtoken`, `pg` (PostgreSQL via Supavisor Session Pooler `:5432`), optional `redis@6.4.0`
- **Frontend:** React 19, Vite 8, Tailwind CSS v4
- **AI Providers:** `@google/genai` (`gemini-3.5-flash-lite`) + `groq-sdk` (`openai/gpt-oss-20b`) with deterministic fallbacks
- **Testing:** Vitest + Supertest + 50-seed randomized property tests + 50-client WS tests

---

## Architecture Summary
One Node process (or multiple horizontal nodes behind `REDIS_URL`) serves the Express REST API, WebSocket `/ws` upgrade handler, built Vite SPA (`web/dist`), and single-leader `demo` simulator elected by a dedicated Postgres session advisory lock (`pg_try_advisory_lock`). See [ARCHITECTURE.md](ARCHITECTURE.md) for sequence diagrams, replay protocol, schema, and 100k fan scaling design.

---

## Local Installation & Database Setup

1. Copy [.env.example](.env.example) to `.env` (never commit `.env` or real secrets).
2. Configure environment variables in `.env`:
   - `DATABASE_URL` — Supabase Supavisor **Session Mode `:5432`** URL (`DB_SCHEMA=krikbuzz_dev` locally; production uses `public`).
   - `TEST_DATABASE_URL` — Isolated test database URL (`TEST_DB_SCHEMA=krikbuzz_test`). Refuses to run tests against production.
   - `JWT_SECRET` — Random `>= 32` character secret (required in production; no fallback in code).
   - `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` (`>= 8` chars), `SEED_FAN_EMAIL`, `SEED_FAN_PASSWORD` (`>= 8` chars).
   - `GEMINI_API_KEY`, `GEMINI_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`, `LLM_TIMEOUT_MS` — Optional AI provider credentials.
   - `REDIS_URL` — Optional Redis URI for multi-instance WS Pub/Sub & distributed rate limiting (falls back to local mode when unset).
   - `CORS_ORIGIN` — Optional comma-separated allowed browser origins for HTTP CORS and WebSocket `Origin` checks.
   - `DEMO_RETENTION_HOURS` — Set to `0` (default) to retain full durable ball history in Postgres; set `> 0` only if scheduled cleanup is desired.
3. Install dependencies, migrate, seed, and launch the simulator + UI:
   ```bash
   npm install
   npm run db:migrate
   npm run db:seed
   npm run dev
   ```
   Or run the single-command local demo (migrates + seeds `krikbuzz_dev`, builds if needed, and starts the unified server):
   ```bash
   npm run demo
   ```

## Test Logins

Use these on the live site: https://krikbuzz-live-yaj1.onrender.com

| Role  | Email                | Password            |
| :---- | :------------------- | :------------------ |
| Fan   | fan@krikbuzz.live    | <fan@12345>      |
| Admin | admin@krikbuzz.live  | <admin@1234>    |

- These accounts exist only for this evaluation, and the passwords are not used anywhere else.
- Anyone can also create their own fan account with the signup form. Signup always creates a `fan`, even if the request asks for `admin`.
- The admin account can call `POST /api/matches/:id/simulate` and `GET /api/metrics`. A fan gets `403` and a missing token gets `401`.
- For local development, `npm run db:seed` creates the same two emails from `SEED_ADMIN_PASSWORD` and `SEED_FAN_PASSWORD` in your `.env`.
---

## Security Advisory: Required Production Credential Rotation
Because earlier commit `59ac0a4` temporarily placed plain-text test seed passwords into `README.md` on the public repository, **rotate production credentials before evaluation**:
1. In the **Render Dashboard → Environment**, generate new strong values (`>= 16` random chars) for `SEED_ADMIN_PASSWORD`, `SEED_FAN_PASSWORD`, and `JWT_SECRET` (if any shared secret was reused). Do **not** paste them into git or docs.
2. Redeploy (`Manual Deploy → Deploy latest commit`) so `seedDatabase()` (`ON CONFLICT (email) DO UPDATE`) re-hashes the new passwords into the production `users` table with `bcrypt`.
3. Optionally review any API keys if ever exposed externally and share demo reviewer credentials only via a private channel.

---

## API & WebSocket Documentation
Full OpenAPI 3.0.3 schema is in [openapi.yaml](openapi.yaml). Core endpoints:
- `GET /api/health` → `200 {"status":"ok"}`
- `GET /api/health/db` → `200 {"status":"ok","db":"ok"}` (`503` on DB failure)
- `POST /api/auth/signup` `{email,password,name}` → `201 {"token","user"}` (role hardcoded `'fan'`)
- `POST /api/auth/login` `{email,password}` → `200 {"token","user"}` (`429` rate limited)
- `GET /api/matches` / `GET /api/matches/:id`
- `GET /api/matches/:id/balls?since=<seq>` → `200 {"balls":[...],"replayGap":null|{...}}`
- `POST /api/matches/:id/predictions` `{innings,over,bucket}` → `201` (`409` duplicate/locked)
- `GET /api/matches/:id/leaderboard` → `200 {"leaderboard":[...],"fanOfTheOver":...}`
- `POST /api/matches/:id/chat` `{text}` → `201` (`422` moderated abuse, `429` >= 6 req/10 s, `503` moderation unavailable)
- `POST /api/matches/:id/ask` `{question}` → `200 {"answer":"..."}`
- `POST /api/matches/:id/simulate` (admin only: `401`/`403`)
- `GET /api/metrics` (admin only telemetry) · `GET /api/matches/:id/summary` · `GET /api/matches/:id/insights` · `GET/POST /api/matches/:id/reactions`

### WebSocket `/ws?matchId=<id>[&since=<seq>]`
- Enforces `Origin` validation (`403` on disallowed browser origins) and slow-consumer eviction (`bufferedAmount > 128 KB`).
- Sends `{"type":"connected","matchId","since","serverTime"}` first, followed by ordered replay rows (`seq > since`, or active `cycle` when `since` is omitted).
- Emits `{"type":"replay_gap","requestedSince","expectedSeq","earliestAvailableSeq","latestSeq"}` whenever replayed `seq` values have a missing gap, then streams `{"type":"ball","seq":...,"sentAt":...}` and async `{"type":"commentary","seq":...}`, `"chat"`, `"reaction"`, `"leaderboard"`, and `"innings_summary"` frames.

---

## Testing & Verification Commands
```bash
npm run typecheck
npm test
npm run build
npm run loadtest -- http://localhost:3000 --clients=50 --duration=15
npm run verify:live -- http://localhost:3000
npm run smoke:live -- http://localhost:3000
NODE_ENV=development npx tsx scripts/cleanup-smoke-data.ts --dry-run
```

---

## Production Deployment & Always-Live Hosting Caveats
- **Single Render Service (`render.yaml`):** `buildCommand: npm ci && npm run build`, `startCommand: npm start`, `healthCheckPath: /api/health`.
- **Important Free-Tier Limitation:** **Render Free instances spin down after ~15 minutes of inactivity.** An always-live 24/7 background simulator cannot be guaranteed on a sleeping free plan without external `GET /api/health` keep-alive pings (every 5 minutes) or upgrading `render.yaml` to an always-on instance (`plan: starter`).

---

## Feature Status (Honest)
- **M1–M4, M6, G2 (`VERIFIED`):** Covered by local unit/property/contract suites against `krikbuzz_test` (with deterministic mock LLMs in CI). Live Render deployment checks are documented in [TOMORROW.md](TOMORROW.md) and **pending re-push/deploy verification** of this security & reliability batch.
- **M5 Moderation Fail-Closed (`VERIFIED` locally):** Verified `422` blocklist, `429` sequential rate limit, XML prompt isolation, and `503 Retry-After` when AI moderation is offline/slow (`tests/moderation.test.ts`, `tests/chat.commentary.contract.test.ts`). Note: requires `GROQ_API_KEY` or `GEMINI_API_KEY` configured in production for non-blocklist chat messages to be approved (`201`).
- **G1 Multi-Instance Redis Pub/Sub & Rate Limiting (`VERIFIED` locally via in-process RESP2 broker; Managed Cloud Redis `UNVERIFIED`):** Verified across 2 local HTTP/WS/Simulator instances for single leader election, ordered ball/chat fan-out, cross-instance shared `429` rate limits, and graceful broker disconnect (`tests/redis.pubsub.test.ts`).
- **Bonus PWA, Wicket Browser Alerts, Voice Ask (`BUILD VERIFIED` / Mobile Phone Prompts `UNVERIFIED`):** Closed-tab VAPID Web Push omitted (`UNVERIFIED`).

---

## AI Usage Log
- Initial TypeScript/Express/WebSocket/React architecture, deterministic scoring engine, 20 T20 scripts, Supabase/advisory-lock guards, and G1/G2 stretch features were developed pair-programming with AI assistance.
- Audit & hardening passes added 50-seed randomized scorecard property tests, 20-way prediction race tests, fail-closed `503` moderation safety, `Origin`-checked WS upgrades, explicit `replay_gap` detection & durable Postgres retention, Redis distributed rate limiting & disconnect handling, 50-client <1s WS fan-out + restart recovery tests, and credential hygiene + rotation docs.
- Stabilization & QA pass fixed Ask AI stale/cross-innings consistency (`REPEATABLE READ READ ONLY` snapshot in `loadCurrentCycleScoreboard`, deterministic server stat resolution, `Cache-Control: no-store`, frontend `AbortController` + sequence guard), hardened Gemini/Groq shared 429/RPD cooldowns & key redaction, fixed distributed Redis rate-limit fixed-window boundary bursts, and built a safe reversible transaction-backed smoke-data cleanup script (`scripts/cleanup-smoke-data.ts`).
