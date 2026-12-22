# Krikbuzz Live

Krikbuzz Live is a real-time T20 cricket match centre built with TypeScript, Express 5, WebSockets (`ws`), React 19, and PostgreSQL.
It pairs a deterministic scoring engine and gap-free WebSocket replay (`?since=`) with live over predictions, multilingual-moderated chat, and batched AI commentary.
Ask the Match restricts Gemini/Groq to typed server queries with numeric grounding checks so no cricket stat is ever hallucinated.

- **Live URL:** https://krikbuzz-live-yaj1.onrender.com
- **Docs:** [PLAN.md](PLAN.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [WALKTHROUGH.md](WALKTHROUGH.md) · [PROGRESS.md](PROGRESS.md)

## Stack
- **Backend:** TypeScript, Node.js, Express 5, `ws`, Zod v4, `bcrypt`, `jsonwebtoken`, `pg` (Supabase PostgreSQL via Supavisor Session Pooler `:5432`)
- **Frontend:** React 19, Vite 8, Tailwind CSS v4 (mobile-first `360 px+`, keyboard & screen-reader accessible)
- **AI:** `@google/genai` (`gemini-3.5-flash-lite`) for 25-ball batch commentary; `groq-sdk` (`openai/gpt-oss-20b`) reserved for moderation & Ask the Match
- **Tests:** Vitest + Supertest + `scripts/loadtest.ts`

## Setup
1. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (Supavisor Session Mode `:5432`), `DB_SCHEMA=krikbuzz_dev` (local dev), `TEST_DATABASE_URL` (`TEST_DB_SCHEMA=krikbuzz_test`), `JWT_SECRET` (≥32 chars), `SEED_ADMIN_PASSWORD` (≥8 chars), `SEED_FAN_PASSWORD` (≥8 chars), and optional `GEMINI_API_KEY` / `GROQ_API_KEY`. There are no default secret or password fallbacks in code.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run additive database migrations & seed test logins:
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
4. Start development servers (backend + Vite dev server):
   ```bash
   npm run dev
   ```
5. Build & run single production server (Render):
   ```bash
   npm run build
   npm start
   ```
6. Run unit + contract tests and WebSocket load test:
   ```bash
   npm test
   npm run loadtest -- http://localhost:3000 --clients=50 --duration=15
   ```

## Test Logins (Seeded from Environment)
Seeded idempotently via `npm run db:seed` (or first server boot) using credentials from `.env` / Render environment variables (passwords are never stored in code or docs):
| Role | Default Email (`SEED_*_EMAIL`) | Password Env Var |
| :--- | :--- | :--- |
| `admin` | `admin@krikbuzz.live` | `SEED_ADMIN_PASSWORD` |
| `fan` | `fan@krikbuzz.live` | `SEED_FAN_PASSWORD` |

## Feature Status (Honest)
- **M1 Auth & Roles (`VERIFIED`):** Bcrypt passwords, JWT bearer auth, signup always enforces `fan`, `requireRole('admin')` guards `POST /api/matches/:id/simulate`, login rate-limited (`429`).
- **M2 Live Feed & Simulator (`VERIFIED`):** Pure deterministic `deriveMatchScoreboard()` (`src/engine/scoring.ts`), 20 seeded T20 scripts, dedicated `pg.Client` advisory lock (`src/db/advisoryLock.ts` + `src/engine/simulator.ts`), 2.5 s loop, cycle rollover, DB resume, 6 h ball pruning, `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=`, `POST /api/matches/:id/simulate` (no pause).
- **M3 Realtime & Replay (`VERIFIED`):** Persist-first broadcast, race-free live buffering during DB replay + deduplication, omit `since` = current cycle only, ping/pong heartbeats, slow-socket drop, reconnect backoff + jitter (`web/src/lib/wsClient.ts` never sends `since=0`), verified with 50-client local loadtest.
- **M4 Predictions & Leaderboard (`VERIFIED`):** 1-based overs, transactional over-lock on 1st delivery (`409`), unique per user/match/cycle/innings/over, idempotent `10`/`3`/`0` settlement, live leaderboard.
- **M5 Chat & Moderation (`VERIFIED`):** Realtime match chat, 5 msgs / 10 s (`429`), English/Hindi/Telugu Latin-script AI moderation (`422`) with blocklist fallback & XML prompt-injection isolation, plain-text React rendering.
- **M6 AI Commentary & Ask (`VERIFIED`):** Non-blocking `type: "commentary"` keyed by `seq`, 25-ball batch pre-generation cached by `(script_id, ball_key)` + template fallback; Ask the Match uses typed server query functions + numeric grounding verifier + deterministic fallback parser.
- **M7 UI Quality & Accessibility (`VERIFIED`):** 360 px mobile layout, loading/empty/error/reconnecting states, skip link, arrow-key tablist/tabpanel ARIA roles, visible focus outlines, `aria-live` scoreboard.
- **G2 Innings Summary (`VERIFIED` locally):** Code-computed innings totals, top scorer, best bowler, and peak over with 3 numeric-grounded highlight bullets (`GET /api/matches/:id/summary` + realtime `innings_summary` WS event) verified in `tests/summary.test.ts`; live Render deploy verification pending push/morning check.
- **G1 Multi-Instance Redis Pub/Sub (`VERIFIED` locally via in-process RESP2 broker; cloud Redis `UNVERIFIED`):** Optional `REDIS_URL` bus (`src/ws/pubsub.ts`) defaulting cleanly to local in-process delivery when unset; verified across 2 local instances sharing `krikbuzz_test` advisory lock + cross-instance WS fan-out in `tests/redis.pubsub.test.ts`. Managed Upstash/Redis multi-instance cloud testing requires `REDIS_URL` provisioning (`MORNING.md`).
- **Bonus PWA, Wicket Alerts & Voice Ask (`BUILD VERIFIED` / Browser UI `UNVERIFIED`):** PWA manifest + network-first offline scorecard service worker (`web/public/sw.js`), in-tab browser `Notification` API wicket alerts toggle, and Web Speech API Voice Ask (`web/src/components/AskPanel.tsx`). Interactive mobile browser prompts and closed-tab VAPID server Web Push (omitted without VAPID keys) require manual verification (`MORNING.md`).

## AI Usage Log
- **Phase 1:** Designed `PLAN.md`, verified 2026 Supabase/Render/Gemini/Groq limits against primary docs, scaffolded Express 5 + React 19 + Tailwind v4 project, Postgres schema/migrations/seed, test-DB & advisory-lock isolation, strict secret validation, `/api/health` + `/api/health/db`, auth + rate limiting, and Day-1 WS proof.
- **Phase 2:** Built pure T20 scoring engine, 20 seeded T20 scripts, dedicated-connection advisory lock simulator with serialized step queue & 6 h pruning, match/balls/simulate routes, and Vitest unit + contract tests; fixed Vitest parallel DB test contention (`fileParallelism: false`) and enforced non-prod `public` schema refusal.
- **Phase 3:** Built buffer+replay+dedupe WS hub, ping/pong eviction, `wsClient.ts` backoff+jitter (never sending `since=0`), and live Scoreboard/BallFeed/Matches UI; verified with reconnect/heartbeat tests.
- **Phase 4:** Built transactional over-lock validation, idempotent `settled_at IS NULL` scoring into `leaderboard_scores`, WS leaderboard refresh, and prediction/leaderboard UI; verified with `tests/predictions.test.ts`.
- **Phase 5:** Built dual-provider `llm.ts`, multilingual moderation, 25-ball batched commentary caching, and numeric-grounded Ask; verified with mocked-LLM Vitest suites (11 files, 45 tests) plus 5 live Gemini/Groq smoke calls (fixing `gpt-oss-20b` reasoning token headroom `max_tokens >= 1024`).
- **Phase 6:** Polished M7 accessibility (`skip link`, ARIA tabpanels + arrow navigation, error retry, 360 px overflow protection), built `scripts/loadtest.ts` (verified 50 local WS clients with 0 missing balls, `p95=72ms`, `max=74ms`), ran full secret scan (0 live secret hits), and authored `ARCHITECTURE.md` & `WALKTHROUGH.md`.
- **Phase 7:** Implemented G2 innings summary (`src/ai/summary.ts`, `src/routes/summary.ts`, `web/src/components/InningsSummaryCard.tsx`), G1 optional `REDIS_URL` Pub/Sub fan-out (`src/ws/pubsub.ts`, `src/ws/hub.ts`), PWA offline shell/service worker (`web/public/sw.js`, `manifest.webmanifest`, `icon.svg`), open-tab browser wicket alerts, and Web Speech Voice Ask; verified all 13 Vitest suites (51/51 tests including 2-instance RESP2 Pub/Sub and G2 grounding tests) and finalized `MORNING.md`.
