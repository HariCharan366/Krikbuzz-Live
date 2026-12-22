# Krikbuzz Live

Real-time T20 cricket match centre with live ball-by-ball WebSocket updates, gap-free replay, over predictions, moderated chat, and grounded AI commentary/Q&A.

## Stack
- **Backend:** TypeScript, Node.js, Express 5, `ws`, Zod v4, `bcrypt`, `jsonwebtoken`, `pg` (Supabase PostgreSQL)
- **Frontend:** React 19, Vite 8, Tailwind CSS v4 (mobile-first 360 px+)
- **AI:** `@google/genai` (`gemini-3.5-flash-lite`) for 25-ball batch commentary; `groq-sdk` (`openai/gpt-oss-20b`) reserved for moderation & Ask the Match
- **Tests:** Vitest + Supertest

## Setup
1. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (Supavisor Session Mode port `5432`), `TEST_DATABASE_URL`, `JWT_SECRET` (≥32 chars), `SEED_ADMIN_PASSWORD` (≥8 chars), and `SEED_FAN_PASSWORD` (≥8 chars). There are no default secret or password fallbacks in code.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run database migrations & seed test logins:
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

## Test Logins (Seeded from Environment)
| Role | Default Email (`SEED_*_EMAIL`) | Password Env Var |
| :--- | :--- | :--- |
| `admin` | `admin@krikbuzz.live` | `SEED_ADMIN_PASSWORD` |
| `fan` | `fan@krikbuzz.live` | `SEED_FAN_PASSWORD` |

## Feature Status (Honest)
- **Phase 1 (`VERIFIED`):** Repo scaffold, `.gitignore`/`.env.example`, Postgres schema/migration/seed, `testGuard` + database-wide advisory lock key isolation, strict fail-fast production secret/password validation, `GET /api/health` + `GET /api/health/db`, `POST /api/auth/signup` (enforces `fan` role), `POST /api/auth/login` (bcrypt, JWT, rate-limit `429`), RBAC middleware (`401`/`403`), `/ws` ping/pong heartbeat proof.
- **Phase 2 (`VERIFIED`):** Pure deterministic T20 scoring engine (`src/engine/scoring.ts`), 20 seeded deterministic T20 scripts (`src/engine/scripts.ts`), dedicated-connection advisory lock simulator (`src/engine/simulator.ts`, 2.5 s loop, cycle rollover, DB resume, 6 h ball pruning, no pause), `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=`, and `POST /api/matches/:id/simulate` (admin only).
- **Phase 3 (`VERIFIED`):** Race-free WebSocket replay hub (`src/ws/hub.ts`: persist-first broadcast, buffer live balls during DB replay + deduplicate, omit `since` = current cycle only, ping/pong heartbeats, slow-socket drop), reconnect client (`web/src/lib/wsClient.ts`: `lastSeq`, backoff+jitter, never `since=0`), mobile-first Live Match Centre (`Scoreboard.tsx`, `BallFeed.tsx`, `MatchesPage.tsx`, `MatchCentrePage.tsx`).
- **Phase 4 (`VERIFIED`):** Transactional 1-based over predictions (`POST /api/matches/:id/predictions`, `GET /api/matches/:id/predictions`, `GET /api/matches/:id/leaderboard`), locks inside DB transaction when the over's 1st delivery is bowled (`409` on locked/duplicate, `400` on invalid bucket/over), idempotent bucket scoring (`10` exact / `3` adjacent / `0` miss), live WS leaderboard refresh, `PredictionPanel.tsx` & `LeaderboardPanel.tsx`.
- **Phase 5 (`VERIFIED`):** Realtime chat (`POST /api/matches/:id/chat`, max 5 msgs/10s → `429`, multilingual English/Hindi/Telugu Latin-script AI moderation → `422` with blocklist fallback & XML prompt-injection isolation, safe plain-text rendering); non-blocking AI commentary (`src/ai/commentary.ts`, 25-ball batch pre-generation cached by `(script_id, ball_key)` in `ai_commentary_cache` + `src/ai/seedCommentary.json`, template fallback); grounded Ask the Match (`POST /api/matches/:id/ask`, typed query picker → server code computes all numbers → numeric grounding check + deterministic fallback parser).
- **Phases 6–7:** Pending (UI polish, load test, 10-min soak, docs, stretch goals).

## AI Usage Log
- **Phase 1:** Used AI pair programming (Antigravity / Gemini) to design `PLAN.md`, verify current 2026 Supabase/Render/Gemini/Groq limits against primary docs, scaffold the TypeScript Express 5 + React/Vite/Tailwind v4 project, implement Postgres schema/migrations/seed, test-DB & advisory-lock namespace isolation, strict secret validation, `GET /api/health` + `GET /api/health/db`, JWT/bcrypt auth routes with rate limiting, and Day-1 WebSocket heartbeat verification. All code reviewed, typed, built, and tested locally.
- **Phase 2:** Used AI pair programming to design and verify the pure scoring engine, 20 seeded T20 match scripts, dedicated-connection Postgres advisory lock simulator with serialized step queue & 6 h pruning, match/balls/simulate endpoints, and Vitest unit + contract suites (6 files, 31 tests). Also fixed Vitest parallel contract test DB contention (`fileParallelism: false`) and enforced non-prod `public`-schema refusal.
- **Phase 3:** Used AI pair programming to implement the buffer+replay+dedupe WebSocket hub, ping/pong dead-socket eviction, `MatchWsClient` with exponential backoff+jitter (never sending `since=0`), and the live Scoreboard / BallFeed / Matches UI sharing the pure scoring engine. Verified with reconnect & heartbeat Vitest tests.
- **Phase 4:** Used AI pair programming to implement transactional over-lock checks (`FOR UPDATE` match-row lock + unique constraint), idempotent `settled_at IS NULL` scoring into `leaderboard_scores`, WS leaderboard notifications, and prediction/leaderboard UI panels. Verified with `tests/predictions.test.ts` (8 files, 37 tests).
- **Phase 5:** Used AI pair programming to build `src/ai/llm.ts` (dual-provider Gemini/Groq queues, timeouts, 429 cooldown circuit-breaker, graceful key-less fallback), multilingual moderation, 25-ball batched commentary caching, and numeric-grounded Ask the Match. Verified with mocked-LLM tests (11 files, 45 tests) plus 5 live smoke calls (confirming Gemini 25-ball batch & Groq `gpt-oss-20b` headroom fix `max_tokens >= 1024`).
