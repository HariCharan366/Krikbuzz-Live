# Krikbuzz Live

Krikbuzz Live is a real-time T20 cricket match centre built with TypeScript, Express 5, WebSockets (`ws`), React 19, and PostgreSQL.
It pairs a deterministic scoring engine and gap-free WebSocket replay (`?since=`) with live over predictions, multilingual-moderated chat, and batched AI commentary.
Ask the Match restricts Gemini/Groq to typed server queries with numeric grounding checks so no cricket stat is ever hallucinated.

- **Live URL:** https://krikbuzz-live-yaj1.onrender.com
- **API Spec:** [openapi.yaml](openapi.yaml) · **CI:** [.github/workflows/ci.yml](.github/workflows/ci.yml)
- **Docs:** [PLAN.md](PLAN.md) · [AUDIT.md](AUDIT.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [WALKTHROUGH.md](WALKTHROUGH.md) · [PROGRESS.md](PROGRESS.md) · [MORNING.md](MORNING.md)

## Stack
- **Backend:** TypeScript, Node.js, Express 5, `ws`, Zod v4, `bcrypt`, `jsonwebtoken`, `pg` (Supabase PostgreSQL via Supavisor Session Pooler `:5432`), optional Redis (`redis@6.4.0`)
- **Frontend:** React 19, Vite 8, Tailwind CSS v4 (mobile-first `360 px+`, Dark & Light themes, PWA service worker, SVG run/wagon charts, keyboard & screen-reader accessible)
- **AI:** `@google/genai` (`gemini-3.5-flash-lite`) for 25-ball batch commentary; `groq-sdk` (`openai/gpt-oss-20b`) reserved for moderation & Ask the Match
- **Tests:** Vitest + Supertest + 50-seed randomized property suite + 50-client WS loadtest + Chrome headless Lighthouse (`13.9.1`)

## Setup & One-Command Demo
1. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (Supavisor Session Mode `:5432`), `DB_SCHEMA=krikbuzz_dev` (local dev), `TEST_DATABASE_URL` (`TEST_DB_SCHEMA=krikbuzz_test`), `JWT_SECRET` (≥32 chars), `SEED_ADMIN_PASSWORD` (≥8 chars), `SEED_FAN_PASSWORD` (≥8 chars), and optional `GEMINI_API_KEY` / `GROQ_API_KEY` / `REDIS_URL` / `CORS_ORIGIN`. There are no default secret or password fallbacks in code.
2. Install dependencies:
   ```bash
   npm install
   ```
3. **One-command local demo** (migrates + seeds `krikbuzz_dev`, builds if needed, starts unified API + WS + UI):
   ```bash
   npm run demo
   ```
4. Manual development / production / verification commands:
   ```bash
   npm run db:migrate
   npm run db:seed
   npm run dev
   npm run build
   npm start
   npm test
   npm run loadtest -- http://localhost:3000 --clients=50 --duration=15
   ```

## Test Logins (Seeded from Environment)
Seeded idempotently via `npm run db:seed`, `npm run demo`, or first server boot using credentials from `.env` / Render environment variables (passwords are never stored in code or docs):
| Role | Default Email (`SEED_*_EMAIL`) | Password Env Var |
| :--- | :--- | :--- |
| `admin` | `admin@krikbuzz.live` | `SEED_ADMIN_PASSWORD` |
| `fan` | `fan@krikbuzz.live` | `SEED_FAN_PASSWORD` |

## Feature Status (Honest)
- **M1 Auth & Roles (`VERIFIED`):** Bcrypt passwords (`$2b$10$`), JWT bearer auth, signup always enforces `fan`, `requireRole('admin')` guards `/api/matches/:id/simulate` and `/api/metrics`, login rate-limited (`429`), expired/tampered JWTs return `401`.
- **M2 Live Feed & Simulator (`VERIFIED`):** Pure deterministic `deriveMatchScoreboard()` (`src/engine/scoring.ts`) property-tested across 50 randomized 2-innings matches, 20 seeded T20 scripts, dedicated `pg.Client` advisory lock with DB backend-kill recovery drill, 2.5 s loop, cycle rollover, 6 h pruning, `/api/matches`, `/api/matches/:id`, `/api/matches/:id/balls?since=`, `/api/matches/:id/simulate` (no pause).
- **M3 Realtime & Replay (`VERIFIED`):** Persist-first broadcast, buffer+replay+dedupe, omit `since` = current cycle only, ping/pong heartbeats, `128 KB` slow-socket eviction, reconnect backoff+jitter + Catch-Up banner (`0` missing/dups/gaps in 50-client local loadtest and 20-client concurrent mid-match reconnect test).
- **M4 Predictions & Leaderboard (`VERIFIED`):** Transactional over lock (`409`), 20-request concurrency race test (`1x 201, 19x 409`), idempotent `10/3/0` scoring, leaderboard with accuracy %, streaks, and Fan of the Over badge.
- **M5 Chat & Moderation (`VERIFIED`):** Realtime match chat, 5 msgs / 10 s (`429`), English/Hindi/Telugu Latin & script abuse blocked (`422`) including stretched/spaced obfuscations even when LLM is down, XML isolation, plain-text React XSS safety.
- **M6 AI Commentary & Ask (`VERIFIED`):** Non-blocking `type: "commentary"` (verified < 200 ms ball delivery even under 4 s hung LLM), 25-ball aligned batch cache + lookahead prefetch (`idx % 25 >= 15`) + varied single-ball template fallback; Ask verified across 30 factual/unanswerable/injection questions with zero ungrounded numbers and proper singular/plural counts (`1 four, 1 six`).
  - **Honest live commentary split (`https://krikbuzz-live-yaj1.onrender.com`, after `GEMINI_API_KEY` / `GROQ_API_KEY` / `GEMINI_MODEL` / `GROQ_MODEL` enabled on Render):**
    - **Last 100 balls (`seq 13929..14028`):** **`97` AI-generated (`97.0%`)** vs **`3` varied template fallback (`3.0%`)**.
    - **Since redeploy (`118` balls, `seq 13911..14028` at `uptimeSeconds: 300`):** **`111` AI-generated (`94.07%`)** vs **`7` varied template fallback (`5.93%` on cold-start opening balls of uncached scripts before the first batch resolves)**.
    - **Live `/api/metrics` provider status:** `gemini` (`configured: true`, `gemini-3.5-flash-lite`) `8` calls / `5` successes / `3` errors (transient upstream Google `503 UNAVAILABLE` high-demand spikes); `groq` (`configured: true`, `openai/gpt-oss-20b`) `2` automatic failover batch calls (`2/2` successes) plus live moderation calls (`6/6` successes); `commentaryStats`: `109` cache hits, `2` fresh AI generations, `4` template fallbacks, `0` parse errors.
    - *(Historical retained 6 h window of `8,792` balls includes `8,655` older pre-env-var fallback balls that age out naturally after 6 hours.)*
- **M7 UI, Accessibility & Next-Level Polish (`VERIFIED` locally):** Chrome headless Lighthouse Accessibility `100` / Best Practices `100` / SEO `91`; exact `360 px` zero-overflow verified across all 7 tabs, Light/Dark themes, and login screen; over-by-over run chart, wagon-wheel breakdown, full batting/bowling scorecards, FoW, partnerships, last-6 strip, reduced-motion animations, code-computed win probability + key moments, and ball reactions.
- **Reliability & DX (`VERIFIED`):** Structured JSON secret-scrubbing logger (`src/lib/logger.ts`), admin `/api/metrics`, live-feed-first load shedding (`503 Retry-After`), exponential-backoff DB startup retry, idempotent migrations, `npm run demo`, [openapi.yaml](openapi.yaml), and [.github/workflows/ci.yml](.github/workflows/ci.yml).
- **G1 Multi-Instance Redis Pub/Sub (`VERIFIED` locally via RESP2 broker; Cloud Redis `UNVERIFIED`):** Proven locally across 2 instances sharing `krikbuzz_test` advisory lock; managed external `REDIS_URL` needs provisioning on Render ([MORNING.md](MORNING.md)).
- **G2 Innings Summary (`VERIFIED`):** Code-verified 3-highlight summaries (`GET /api/matches/:id/summary` + `innings_summary` WS event).
- **Bonus PWA, Browser Wicket Alerts & Voice Ask (`BUILD VERIFIED` / Mobile Browser Prompts `UNVERIFIED`):** Offline shell service worker, open-tab `Notification` toggle, Web Speech Voice Ask compile and serve cleanly; real phone permissions & closed-tab VAPID server push remain `UNVERIFIED` ([MORNING.md](MORNING.md)).

## AI Usage Log
- **Phase 1–5:** Used AI coding assistance for scaffolding TypeScript Express 5 + React 19 + Tailwind v4 architecture, Supabase pooler & schema-isolation guards, dedicated advisory-lock lifecycle, deterministic cricket engine & 20 T20 scripts, buffer+replay WS hub, dual-provider LLM router (`gemini-3.5-flash-lite` 25-ball batches + `openai/gpt-oss-20b` interactive moderation/Ask with numeric grounding), plus 5 live AI smoke calls.
- **Phase 6:** Polished M7 keyboard/ARIA accessibility, executed 50-client WS loadtest + 10-minute uninterrupted WS soak, scanned git history for secrets, and authored initial `ARCHITECTURE.md` & `WALKTHROUGH.md`.
- **Phase 7:** Added G2 grounded innings summary (`src/ai/summary.ts`), G1 optional `REDIS_URL` Pub/Sub layer + 2-instance RESP2 test (`src/ws/pubsub.ts`), PWA service worker, in-tab wicket alerts, Voice Ask, and `MORNING.md`.
- **Part 1 Audit (`AUDIT.md`):** Independently wrote and executed 10 adversarial break-tests (50-seed randomized scorecard property suite, 20-request prediction concurrency race, 30-question Ask injection battery, 4 s hung commentary check, Postgres lock `pg_terminate_backend` recovery, HTTP security/CORS/`413` probes, Chrome Lighthouse `360x800`). Caught and fixed 3 real baseline failures (moderation stretched/spaced obfuscation, missing HTTP security headers/CORS & `500` on >100 KB payload, low-contrast dark-mode placeholders).
- **Part 2 Next Level:** Added full scorecard/FoW/partnerships/over-chart/wagon-wheel panels, documented `logistic-t20-v1` win-probability + key-moments engine (`src/engine/insights.ts`), Light/Dark theme + reduced-motion boundary animations, leaderboard streaks/accuracy/Fan of the Over + rate-limited ball emoji reactions, WS Catch-Up banner, structured logger, admin `/api/metrics`, live-feed-protecting load shedder, DB retry backoff, `npm run demo`, `openapi.yaml`, and GitHub Actions CI.
- **Performance & Live Commentary Audit:** Collapsed simulator DB persistence from 7 round trips to 1 atomic CTE with `LeaderMatchState` in memory, added `sentAt` + RTT-halving clock-offset calibration in `scripts/loadtest.ts`, `commitToBroadcastMs` + `llmProviders` + `commentaryStats` in `/api/metrics`, `scripts/verify-live.ts`, 25-ball aligned lookahead prefetch (`maxTokens: 4096`, `20 s` batch timeout) + varied single-ball templates (`src/ai/commentary.ts`), and singular/plural fixes (`formatCount`). Executed 4 targeted local LLM smoke probes on `krikbuzz_dev` and documented live AI-vs-fallback telemetry above.
