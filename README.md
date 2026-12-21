# Krikbuzz Live

Real-time T20 cricket match centre with live ball-by-ball WebSocket updates, gap-free replay, over predictions, moderated chat, and grounded AI commentary/Q&A.

## Stack
- **Backend:** TypeScript, Node.js, Express 5, `ws`, Zod v4, `bcrypt`, `jsonwebtoken`, `pg` (Supabase PostgreSQL)
- **Frontend:** React 19, Vite 8, Tailwind CSS v4 (mobile-first 360 px+)
- **AI:** `@google/genai` (`gemini-3.5-flash-lite`) for 25-ball batch commentary; `groq-sdk` (`openai/gpt-oss-20b`) reserved for moderation & Ask the Match
- **Tests:** Vitest + Supertest

## Setup
1. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (Supavisor Session Mode port `5432`), `TEST_DATABASE_URL`, and `JWT_SECRET`.
2. Install dependencies:
   ```bash
   npm install
   npm --prefix web install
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

## Test Logins (Seeded)
| Role | Email | Password |
| :--- | :--- | :--- |
| `admin` | `admin@krikbuzz.live` | `AdminPass123!` |
| `fan` | `fan@krikbuzz.live` | `FanPass123!` |

*(Configured via `SEED_*` environment variables in `.env`.)*

## Feature Status (Honest)
- **Phase 1 (Current):** Repo scaffold, `.gitignore`/`.env.example`, Postgres schema/migration/seed, `testGuard` isolation, `GET /api/health`, `POST /api/auth/signup` (enforces `fan` role), `POST /api/auth/login` (bcrypt, JWT, rate-limit `429`), RBAC middleware (`401`/`403`), `/ws` ping/pong heartbeat proof, and mobile-first Login/Health UI served by Express.
- **Phases 2–7:** Pending (Scoring engine, simulator, WS replay, predictions, chat/moderation, AI commentary/Ask, load test, stretch goals).

## AI Usage Log
- **Phase 1:** Used AI pair programming (Antigravity / Gemini) to design `PLAN.md`, verify current 2026 Supabase/Render/Gemini/Groq limits against primary docs, scaffold the TypeScript Express 5 + React/Vite/Tailwind v4 project, implement Postgres schema/migrations/seed, test-DB isolation guard, JWT/bcrypt auth routes with rate limiting, and Day-1 WebSocket heartbeat verification. All code reviewed, typed, built, and tested locally.
