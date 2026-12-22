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

### Phase 4 — Over Predictions & Live Leaderboard (`VERIFIED` locally; push pending)
- **Status:** `VERIFIED` (`npm run typecheck`, `npm run build`, and all `8/8` Vitest files / `37/37` tests passing in `krikbuzz_test`).
- **Implemented:** `src/engine/predictions.ts`, `src/routes/predictions.ts`, simulator automatic idempotent settlement + WS `leaderboard` broadcast, `PredictionPanel.tsx`, `LeaderboardPanel.tsx`.
- **Tests:** `tests/predictions.test.ts` (`401`/`400`/`409` locked & duplicate, `10`/`3`/`0` scoring, idempotent double-settlement check).

### Phase 5 — Realtime Chat, Multilingual Moderation & Dual-Provider AI
- **Status:** Pending

### Phase 6 — Polish, Accessibility, Load Test & Deliverables
- **Status:** Pending

### Phase 7 — Stretch Goals (G1 Multi-Instance Redis, G2 Innings Summary, PWA)
- **Status:** Pending
