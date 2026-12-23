# Krikbuzz Live

Krikbuzz Live is a real-time T20 cricket match centre built with TypeScript, Express 5, WebSockets (`ws`), React 19, and PostgreSQL.
It pairs a deterministic scoring engine and gap-free WebSocket replay (`?since=`) with live over predictions, multilingual-moderated chat, and batched AI commentary.
Ask the Match restricts Gemini/Groq to typed server queries with numeric grounding checks so no cricket stat is ever hallucinated.

- **Live URL:** https://krikbuzz-live-yaj1.onrender.com
- **API Spec:** [openapi.yaml](openapi.yaml) · **CI:** [.github/workflows/ci.yml](.github/workflows/ci.yml)
- **Docs:** [PLAN.md](PLAN.md) · [AUDIT.md](AUDIT.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [STUDY_GUIDE.md](STUDY_GUIDE.md) · [WALKTHROUGH.md](WALKTHROUGH.md) · [PROGRESS.md](PROGRESS.md) · [TOMORROW.md](TOMORROW.md)

## Stack
- **Backend:** TypeScript, Node.js, Express 5, `ws`, Zod v4, `bcrypt`, `jsonwebtoken`, `pg` (Supabase PostgreSQL via Supavisor Session Pooler `:5432`), optional Redis (`redis@6.4.0`)
- **Frontend:** React 19, Vite 8, Tailwind CSS v4 (mobile-first `360 px+`, Dark & Light themes, PWA service worker, SVG run/wagon charts, keyboard & screen-reader accessible)
- **AI:** `@google/genai` (`gemini-3.5-flash-lite`) for 25-ball batch commentary; `groq-sdk` (`openai/gpt-oss-20b`) prioritized for realtime moderation fast-lane & Ask the Match (cross-provider fallback enabled)
- **Tests:** Vitest + Supertest + 50-seed randomized property suite + 50-client WS loadtest (`scripts/loadtest.ts`) + live contract smoke (`scripts/live-smoke.ts`) + Chrome headless Lighthouse (`13.9.1`)

## Setup & One-Command Demo
1. Copy [.env.example](.env.example) to `.env` and fill in `DATABASE_URL` (Supavisor Session Mode `:5432`), `DB_SCHEMA=krikbuzz_dev` (local dev), `TEST_DATABASE_URL` (`TEST_DB_SCHEMA=krikbuzz_test`), `JWT_SECRET` (≥32 chars), `SEED_ADMIN_PASSWORD` (≥8 chars), `SEED_FAN_PASSWORD` (≥8 chars), and optional `GEMINI_API_KEY` / `GROQ_API_KEY` / `REDIS_URL` / `CORS_ORIGIN`. There are no default secret or password fallbacks in code.
2. Install dependencies:
   ```bash
   npm install
   ```
3. **One-command local demo** (migrates + seeds `krikbuzz_dev`, builds if needed, starts unified API + WS + UI):
   ```bash
   npm run demo
   ```
4. Manual development, build, and live verification commands:
   ```bash
   npm run db:migrate
   npm run db:seed
   npm run dev
   npm run build
   npm start
   npm test
   npm run loadtest -- https://krikbuzz-live-yaj1.onrender.com --clients=50 --duration=20
   npm run verify:live -- https://krikbuzz-live-yaj1.onrender.com
   npm run smoke:live -- https://krikbuzz-live-yaj1.onrender.com
   ```

## Test Logins (Seeded from Environment)
Seeded idempotently via `npm run db:seed`, `npm run demo`, or first server boot using credentials from `.env` / Render environment variables (passwords are never stored in code or docs):
| Role | Default Email (`SEED_*_EMAIL`) | Password Env Var |
| :--- | :--- | :--- |
| `admin` | `admin@krikbuzz.live` | `SEED_ADMIN_PASSWORD` |
| `fan` | `fan@krikbuzz.live` | `SEED_FAN_PASSWORD` |

## Feature Status (Honest)
- **M1 Auth & Roles (`VERIFIED`):** Bcrypt passwords (`$2b$10$`), JWT bearer auth, signup enforces `fan` (verified live ignoring `role: "admin"`), `requireRole('admin')` guards `/api/matches/:id/simulate` and `/api/metrics` (live RBAC `401`/`403` verified), login rate-limited (`429`), expired/tampered JWTs return `401`.
- **M2 Live Feed & Simulator (`VERIFIED`):** Pure deterministic `deriveMatchScoreboard()` (`src/engine/scoring.ts`) property-tested across 50 randomized 2-innings matches, 20 seeded T20 scripts, dedicated `pg.Client` advisory lock with DB backend-kill recovery drill, 1-RT atomic CTE ball persistence (`clock_timestamp()`), 2.5 s loop, cycle rollover, 6 h pruning preserving `current_cycle`, `/api/matches`, `/api/matches/:id`, `/api/matches/:id/balls?since=`, `/api/matches/:id/simulate` (no pause).
- **M3 Realtime & Replay (`VERIFIED`):** Persist-first broadcast (`commitToBroadcastMs` live `p50=0.57 ms / p95=0.98 ms / max=2.73 ms`), buffer+replay+dedupe, omit `since` = current cycle only, ping/pong heartbeats, `128 KB` slow-socket eviction, reconnect backoff+jitter + Catch-Up banner. Calibrated **live Render 50-client WS loadtest (`12 s`, `300` deliveries):** `50/50` connected, `0` missing/dups/gaps, `persistToReceiveMs` `p50=246 ms / p95=581 ms / max=945 ms`, `sentToReceiveMs` `p50=209 ms / p95=259 ms`.
- **M4 Predictions & Leaderboard (`VERIFIED`):** Transactional over lock (`409`), 20-request concurrency race test (`1x 201, 19x 409`), idempotent `10/3/0` scoring, live smoke verified (`201` open over, `409` duplicate, `409` locked over), leaderboard with accuracy %, streaks, and Fan of the Over badge.
- **M5 Chat & Moderation (`VERIFIED`):** Realtime match chat, 5 attempts / 10 s enforced *before* moderation (`429` verified sequentially on Render: `6` requests completed in `4,744 ms` returning `201, 422, 422, 201, 201, 429`), isolated moderation fast lane (`<= 1.8 s` timeout, zero RPM spacing, Groq >= 60% quota reserved for Ask), English/Hindi/Telugu Latin & script abuse blocked (`422`) even when LLM is down, XML isolation, plain-text React XSS safety.
- **M6 AI Commentary & Ask (`VERIFIED`):** Non-blocking `type: "commentary"`, 25-ball aligned batch cache + lookahead prefetch (`idx % 25 >= 15`, `maxTokens: 4096`) + varied single-ball template fallback; Ask verified locally (30 factual/unanswerable/injection questions) and live on Render (`200` grounded live score, off-topic weather refusal, `"999"` injection rejection) with singular/plural stat formatting.
  - **Honest live commentary split (`https://krikbuzz-live-yaj1.onrender.com`):**
    - **Latest warm-cache window (`seq 14550..14649`):** **`100/100` (`100.0%`) AI-generated**, **`0` template fallback (`0.0%`)**, **`0` pending**, confirmed via server `/api/metrics` (`commentaryStats`: `91` cache hits, `0` template fallbacks, `0` batch parse errors since deploy at `uptimeSeconds: 238`).
    - **Cold-start reference right after Render AI keys first booted (`seq 13911..14028`):** `111/118` (`94.07%`) AI vs `7/118` (`5.93%`) varied template fallback on uncached opening script balls before initial batches settled.
    - **Live `/api/metrics` provider status (`uptimeSeconds: 238`):** `gemini` (`configured: true`, `gemini-3.5-flash-lite`) `7` calls / `4` successes / `3` transient `503 UNAVAILABLE` upstream spikes; `groq` (`configured: true`, `openai/gpt-oss-20b`) `8` calls / `6` successes / `2` errors (0 rate limits, 0 cooldowns).
- **M7 UI, Accessibility & Next-Level Polish (`VERIFIED` locally; two-phone check remaining):** Chrome headless Lighthouse Accessibility `100` / Best Practices `100` / SEO `91`; exact `360 px` zero-overflow verified across all 7 tabs, Light/Dark themes, and login screen; over-by-over run chart, wagon-wheel breakdown, full batting/bowling scorecards, FoW, partnerships, last-6 strip, reduced-motion animations, code-computed win probability + key moments, and ball reactions. Interactive two-phone touch check documented in [TOMORROW.md](TOMORROW.md).
- **Reliability & DX (`VERIFIED`):** Structured JSON secret-scrubbing logger (`src/lib/logger.ts`), admin `/api/metrics`, live-feed-first load shedding (`503 Retry-After`), exponential-backoff DB startup retry, idempotent migrations, `npm run demo`, `npm run smoke:live`, [openapi.yaml](openapi.yaml), and [.github/workflows/ci.yml](.github/workflows/ci.yml).
- **G1 Multi-Instance Redis Pub/Sub (`VERIFIED` locally via RESP2 broker; Cloud Redis `UNVERIFIED`):** Proven locally across 2 instances sharing `krikbuzz_test` advisory lock; managed external `REDIS_URL` remains `UNVERIFIED` ([TOMORROW.md](TOMORROW.md)).
- **G2 Innings Summary (`VERIFIED`):** Code-verified 3-highlight summaries (`GET /api/matches/:id/summary` + `innings_summary` WS event).
- **Bonus PWA, Browser Wicket Alerts & Voice Ask (`BUILD VERIFIED` / Mobile Browser Prompts `UNVERIFIED`):** Offline shell service worker, open-tab `Notification` toggle, Web Speech Voice Ask compile and serve cleanly; real phone permissions & closed-tab VAPID server push remain `UNVERIFIED` ([TOMORROW.md](TOMORROW.md)).

## AI Usage Log
- **Phase 1–5:** Used AI coding assistance for scaffolding TypeScript Express 5 + React 19 + Tailwind v4 architecture, Supabase pooler & schema-isolation guards, dedicated advisory-lock lifecycle, deterministic cricket engine & 20 T20 scripts, buffer+replay WS hub, dual-provider LLM router (`gemini-3.5-flash-lite` 25-ball batches + `openai/gpt-oss-20b` interactive moderation/Ask with numeric grounding), plus 5 live AI smoke calls.
- **Phase 6:** Polished M7 keyboard/ARIA accessibility, executed 50-client WS loadtest + 10-minute uninterrupted WS soak, scanned git history for secrets, and authored initial `ARCHITECTURE.md` & `WALKTHROUGH.md`.
- **Phase 7:** Added G2 grounded innings summary (`src/ai/summary.ts`), G1 optional `REDIS_URL` Pub/Sub layer + 2-instance RESP2 test (`src/ws/pubsub.ts`), PWA service worker, in-tab wicket alerts, Voice Ask, and `MORNING.md`.
- **Part 1 Audit (`AUDIT.md`):** Independently wrote and executed 10 adversarial break-tests (50-seed randomized scorecard property suite, 20-request prediction concurrency race, 30-question Ask injection battery, 4 s hung commentary check, Postgres lock `pg_terminate_backend` recovery, HTTP security/CORS/`413` probes, Chrome Lighthouse `360x800`). Caught and fixed 3 real baseline failures (moderation stretched/spaced obfuscation, missing HTTP security headers/CORS & `500` on >100 KB payload, low-contrast dark-mode placeholders).
- **Part 2 Next Level:** Added full scorecard/FoW/partnerships/over-chart/wagon-wheel panels, documented `logistic-t20-v1` win-probability + key-moments engine (`src/engine/insights.ts`), Light/Dark theme + reduced-motion boundary animations, leaderboard streaks/accuracy/Fan of the Over + rate-limited ball emoji reactions, WS Catch-Up banner, structured logger, admin `/api/metrics`, live-feed-protecting load shedder, DB retry backoff, `npm run demo`, `openapi.yaml`, and GitHub Actions CI.
- **Performance, Commentary & Live Smoke Finalization:** Collapsed simulator DB persistence from 7 round trips to 1 atomic CTE with `LeaderMatchState` in memory, added `sentAt` + RTT-halving clock-offset calibration in `scripts/loadtest.ts`, isolated moderation into a non-RPM fast lane (`src/ai/llm.ts`) with rate limiting *before* moderation (`src/routes/chat.ts`), added `scripts/verify-live.ts` and `scripts/live-smoke.ts` (`8/8` end-to-end checks passing on live Render), ran `depcheck` + unused-symbol cleanup checks, and recorded [TOMORROW.md](TOMORROW.md) for final manual phone checks & submission.
