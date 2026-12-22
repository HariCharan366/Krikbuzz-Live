# Krikbuzz Live — Deployment & Progress Log

## Operational Rules
- **Live host:** `https://krikbuzz-live-yaj1.onrender.com`
- **Database safety:** Never manually connect to or modify the live production database/schema. Local development uses `.env` (`DATABASE_URL`), and all automated tests run strictly in the isolated test database/schema (`TEST_DATABASE_URL` + `TEST_DB_SCHEMA=krikbuzz_test`) enforced by `src/db/testGuard.ts`.
- **Deployment rule:** Do not alter Render dashboard settings; deploy exclusively by pushing to `main`.

---

## Phase Status

### Phase 1 — Scaffold, Postgres Schema, Auth & Live Render Deploy (`DONE` · Deployed & Verified)
- **Live URL:** `https://krikbuzz-live-yaj1.onrender.com`
- **Deployed Commit Verified:** `742a6de` (`fix(db): set search_path via pg startup options to avoid connect-event query deprecation`)
- **Live Endpoint Checks (2026-12-22):**
  - `GET /api/health` → `200 OK` `{"status":"ok"}`
  - `GET /api/health/db` → `200 OK` `{"status":"ok","db":"ok"}`
  - `wss://krikbuzz-live-yaj1.onrender.com/ws?matchId=demo` → `{"type":"connected","matchId":"demo","serverTime":"2026-12-22T16:43:31.877Z"}`
- **Automated Test Status:** `npm test` passed (`4` test files, `22` tests passing in `krikbuzz_test` schema); `npm run typecheck` and `npm run build` passed.

### Phase 2 — Pure Scoring Engine, 20 T20 Scripts, Dedicated-Lock Simulator & Balls API (`VERIFIED`)
- **Deployed & Verified on Render (`649fe45`):** `GET https://krikbuzz-live-yaj1.onrender.com/api/matches` returned `HTTP 200` with live `demo` match advancing balls (`lastSeq: 2`, `Mumbai Mavericks vs Chennai Chargers`).
- **Local tests:** `npm test` passed (`6/6` files, `31/31` tests in `krikbuzz_test`); `krikbuzz_dev` migrated & seeded cleanly.

### Phase 3 — WebSocket Replay Hub & Live Match UI (`VERIFIED`)
- **Deployed on Render (`a2ba31f`):** Verified live `/api/matches/demo` advancing every 2.5 s with `openPrediction` and full cycle state (`HTTP 200`).
- **Tests:** `tests/ws.reconnect.test.ts` (4/4 passing).

### Phase 4 — Over Predictions & Live Leaderboard (`VERIFIED`)
- **Deployed on Render (`00b2bf7`):** Verified live `GET https://krikbuzz-live-yaj1.onrender.com/api/matches/demo/leaderboard` returning `HTTP 200`.
- **Tests:** `tests/predictions.test.ts` (2/2 passing).

### Phase 5 — Realtime Chat, Multilingual Moderation & Dual-Provider AI (`VERIFIED` locally; push pending)
- **Status:** `VERIFIED` (`npm run typecheck`, `npm run build`, `11/11` Vitest files / `45/45` mocked-LLM tests passing in `krikbuzz_test`, plus 5 real Gemini/Groq smoke calls verifying 25-ball commentary batching, moderation, and Ask grounding).
- **Implemented:** `src/ai/llm.ts`, `src/ai/moderation.ts`, `src/ai/commentary.ts`, `src/ai/seedCommentary.json` (25 pre-generated lines for `script-01`), `scripts/pregenerate-commentary.ts`, `src/ai/ask.ts`, `src/routes/chat.ts`, `src/routes/ask.ts`, `ChatPanel.tsx`, `AskPanel.tsx`.
- **Tests:** `tests/moderation.test.ts` (3/3), `tests/ask.test.ts` (3/3), `tests/chat.commentary.contract.test.ts` (2/2).

### Phase 6 — Polish, Accessibility, Load Test & Deliverables
- **Status:** Pending

### Phase 7 — Stretch Goals (G1 Multi-Instance Redis, G2 Innings Summary, PWA)
- **Status:** Pending
