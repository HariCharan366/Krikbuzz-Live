# Krikbuzz Live

**A real-time cricket match centre with AI.** An always-live T20 demo match streams every ball to every connected fan over WebSockets. Fans who lose their network catch up without missing a ball. Fans predict each over, chat live, and ask the match questions that are answered only from stored data.

**Live app:** https://krikbuzz-live-yaj1.onrender.com  
**Repository:** https://github.com/HariCharan366/Krikbuzz-Live

> The free Render instance sleeps without traffic. If the first page load is slow, wait up to a minute. An external monitor pings the health endpoint every 5 minutes to keep the demo match running.

## Test logins

| Role  | Email                 | Password           |
| :---- | :-------------------- | :----------------- |
| Fan   | `fan@krikbuzz.live`   | `<fan@12345>`   |
| Admin | `admin@krikbuzz.live` | `<admin@1234>` |

- These accounts exist only for this evaluation, and the passwords are not used anywhere else.
- Anyone can also sign up. Signup always creates a `fan`, even if the request asks for `admin`.
- Only the admin can call `POST /api/matches/:id/simulate` and `GET /api/metrics`. A fan gets `403` and a missing token gets `401`.

## Where to find each requirement

| Requirement | Where it lives |
| :--- | :--- |
| M1 Auth and roles | `src/routes/auth.ts`, `src/middleware/auth.ts` |
| M2 Live feed, scoreboard, simulator | `src/engine/scoring.ts`, `src/engine/simulator.ts`, `src/routes/matches.ts` |
| M3 Realtime fan-out and replay | `src/ws/hub.ts`, `web/src/lib/wsClient.ts` |
| M4 Predictions and leaderboard | `src/engine/predictions.ts`, `src/routes/predictions.ts` |
| M5 Chat, rate limit, moderation | `src/routes/chat.ts`, `src/ai/moderation.ts`, `src/middleware/rateLimit.ts` |
| M6 AI commentary and Ask the match | `src/ai/commentary.ts`, `src/ai/ask.ts`, `src/ai/llm.ts` |
| M7 Mobile UI and accessibility | `web/src/` |
| G1 Redis pub/sub | `src/ws/pubsub.ts` |
| G2 Innings summary | `src/ai/summary.ts` |
| Bonus | PWA (`web/public/sw.js`), in-tab wicket alerts, voice Ask |

## Architecture

```mermaid
flowchart LR
  subgraph Client["Fan device"]
    A["React web app and PWA"]
  end
  subgraph Server["Node.js service on Render"]
    B["Express REST API"]
    C["WebSocket hub at /ws"]
    D["Simulator leader, one ball every 2.5 s"]
    E["AI layer: commentary, moderation, Ask"]
  end
  F[("PostgreSQL on Supabase")]
  G["Gemini"]
  H["Groq"]
  R[("Redis, optional")]
  A -->|"HTTPS"| B
  A <-->|"WSS"| C
  D -->|"one query per ball"| F
  D -->|"after commit"| C
  B --> F
  E --> G
  E --> H
  C <-.->|"pub/sub when REDIS_URL is set"| R
```

One Node process serves the REST API, the WebSocket endpoint and the built React app. The demo simulator runs on one leader at a time, chosen with a Postgres session advisory lock, so a second instance never bowls the same ball twice.

### Life of a ball

```mermaid
sequenceDiagram
  participant S as Simulator leader
  participant DB as PostgreSQL
  participant H as WebSocket hub
  participant F as Fan phone
  S->>DB: insert ball and advance match (one query)
  DB-->>S: committed, ball has the next seq
  S->>H: broadcast the stored ball
  H->>F: ball frame with seq N
  Note over S,H: AI commentary and prediction scoring run off the hot path
  H->>F: commentary frame for seq N, a little later
```

The ball is **stored first and broadcast second**. A fan never sees a ball that is not in the database, so anything a fan sees can be replayed later.

### Reconnect: how a fan gets missed balls

```mermaid
sequenceDiagram
  participant F as Fan phone
  participant H as WebSocket hub
  participant DB as PostgreSQL
  F->>H: connect to /ws?matchId=demo&since=100
  H->>H: start buffering new live balls
  H->>DB: read balls with seq greater than 100, ordered
  DB-->>H: missed balls
  H->>F: missed balls in order, sent in chunks
  H->>F: buffered live balls, skipping any already sent
```

1. The client remembers the last `seq` it saw and reconnects with `since=<seq>`. It uses exponential backoff with jitter.
2. The server starts buffering live balls **before** it reads the database, so nothing falls into a gap.
3. It sends the missed balls in order, waiting for the socket to drain between chunks.
4. It then flushes the buffered balls, dropping any with a `seq` already sent.

If the requested `since` is older than the retained history, the server sends an explicit `replay_gap` message instead of silently skipping balls.

### AI design: why it cannot invent stats

- **Commentary:** one line per ball, written from that ball's data only. Lines are generated in cached batches of 25 balls, off the hot path, and never block the live feed. Gemini is used first and Groq takes over if Gemini fails. If both fail, a varied template line is shown.
- **Ask the match:** the model never writes numbers. It only picks one of a fixed set of typed queries (`get_score`, `get_top_scorer`, `get_best_bowler`, `get_batter_stats`, `get_over_summary`, `get_run_rate`, `get_required_rate`). The server computes the answer from stored balls, and a checker confirms every number in the final answer exists in the data. Questions the data cannot answer, such as "who will win?", get a refusal.
- **Moderation:** a deterministic blocklist (English, Hindi, Telugu) blocks instantly with `422`. An AI check follows with a short time limit. If the AI is unavailable and the blocklist passes, the message is accepted and flagged in the metrics, so one provider outage cannot take chat down.

## Features

- **Scoring engine:** one pure function derives the scoreboard from stored balls. Wides and no-balls add runs but are not legal balls, so `4.2` means 4 full overs and 2 legal balls. Run rate, wickets, fall of wickets, partnerships and the over-by-over chart come from the same data.
- **Predictions:** before each over, fans pick the runs bucket (`0-5`, `6-10`, `11+`). Predictions lock when the over's first ball is bowled, one per fan per over. Scoring is 10 for the right bucket and 3 for the next one, and it can only happen once. The leaderboard shows accuracy, streaks and a Fan of the Over badge.
- **Chat:** realtime per match, rate limited to 5 messages per 10 seconds, checked before moderation.
- **Match insights:** required rate, projected total, win probability (the formula is documented in the UI), key moments, and a three-highlight innings summary whose numbers are computed by code.
- **Other:** dark and light themes, ball reactions, a catch-up banner after reconnecting, a PWA scorecard that works offline, in-tab wicket alerts, and voice Ask.

## API

The full schema is in [`openapi.yaml`](openapi.yaml).

| Method and path | Notes |
| :--- | :--- |
| `GET /api/health` | `{"status":"ok"}` |
| `GET /api/health/db` | Checks the database connection |
| `POST /api/auth/signup`, `POST /api/auth/login` | Return `{"token","user"}`. Bearer auth. Login is rate limited |
| `GET /api/matches`, `GET /api/matches/:id` | Match list and current scoreboard |
| `GET /api/matches/:id/balls?since=<seq>` | `{"balls":[...]}`, every ball after `seq`. Adds `replay_gap` only when `since` is older than the retained history |
| `POST /api/matches/:id/predictions` | `{innings, over, bucket}`. `409` for a duplicate or locked over |
| `GET /api/matches/:id/leaderboard` | Live leaderboard |
| `POST /api/matches/:id/chat` | `{text}`. `422` abuse, `429` over the rate limit |
| `POST /api/matches/:id/ask` | `{question}` returns `{"answer":"..."}` |
| `POST /api/matches/:id/simulate` | Admin only |
| `GET /api/metrics` | Admin only: connections, latency, AI provider health |

Extras: `GET /api/matches/:id/summary`, `/insights`, and `/reactions`.

Status codes: `400` for validation errors, `401` for a missing or bad token, `403` for the wrong role, `409` for prediction conflicts, `422` for moderation blocks, `429` for rate limits.

### WebSocket: `/ws?matchId=<id>[&since=<seq>]`

- First message: `{"type":"connected","matchId","since","serverTime"}`.
- Then ordered replay frames (`seq` greater than `since`, or the current match when `since` is omitted), then live frames.
- Frame types: `ball` (with an increasing integer `seq` and `sentAt`), `commentary`, `chat`, `reaction`, `leaderboard`, `innings_summary`, `replay_gap`.
- The browser's `Origin` header is checked. Slow consumers are dropped once more than 128 KB is waiting to send.

## Measured results

Measured against the live deployment:

| Check | Result |
| :--- | :--- |
| 50 simultaneous WebSocket clients | 50/50 connected, 0 missing, 0 duplicate balls, 0 gaps |
| Stored in database to received by client (p50, p95, max) | 268 ms, 275 ms, 413 ms |
| End-to-end smoke test (`npm run smoke:live`) | 8 of 8 checks passed |
| Stream integrity (`npm run verify:live`) | Strictly increasing `seq`, never more than 6 legal balls in an over |
| Automated tests (`npm test`) | 107 tests in 24 files passing at the last full run |

The load test runs from a laptop with about 0.5 s of network round trip to the server, and the latency figures are corrected for clock offset. Measured before and after one fix: each ball used to take 7 database round trips and now takes 1, which cut delivery time from about 930 ms to about 250 ms.

## Run it locally

Requirements: Node.js 22 or newer, and a PostgreSQL database such as a free Supabase project (session pooler on port 5432).

```bash
cp .env.example .env     # then fill in the values below
npm install
npm run db:migrate
npm run db:seed
npm run dev
```

Or run the one-command demo: `npm run demo`.

| Variable | Purpose |
| :--- | :--- |
| `DATABASE_URL`, `DB_SCHEMA` | Database connection. Use `krikbuzz_dev` locally and `public` in production |
| `TEST_DATABASE_URL`, `TEST_DB_SCHEMA` | Separate test database. Tests refuse to run against production |
| `JWT_SECRET` | Random string of 32 or more characters, required in production |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_FAN_EMAIL`, `SEED_FAN_PASSWORD` | Seeded accounts. Passwords need 8 or more characters |
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL` | Optional AI providers. Without them the app falls back to template commentary, the blocklist, and a deterministic Ask parser |
| `REDIS_URL` | Optional. Enables multi-instance WebSocket fan-out and shared rate limits |
| `CORS_ORIGIN` | Optional allowed browser origins |
| `DEMO_RETENTION_HOURS` | Demo ball history kept, default 6. The current match is always kept |

## Tests and verification

```bash
npm run typecheck
npm test
npm run build
npm run loadtest -- https://krikbuzz-live-yaj1.onrender.com --clients=50 --duration=20
npm run verify:live -- https://krikbuzz-live-yaj1.onrender.com
npm run smoke:live -- https://krikbuzz-live-yaj1.onrender.com
```

Tests cover scoring (including randomized full-innings checks), prediction locking and races, replay with no gaps or duplicates, chat limits and moderation, AI grounding, and a two-instance Redis check.

## Deployment

One Render web service: build `npm ci --include=dev && npm run build`, start `npm start`, health check `/api/health`. The database is Supabase Postgres. Free Render instances sleep after about 15 minutes without traffic, so a monitor pings the health endpoints every 5 minutes to keep the always-live demo running.

## Feature status

| Area | Status |
| :--- | :--- |
| M1 to M7 | Built, tested, and checked on the live deployment |
| G2 innings summary | Built and tested |
| G1 Redis pub/sub | Tested locally with two instances. **Not verified against a managed Redis across live instances** |
| Bonus: PWA, in-tab wicket alerts, voice Ask | Built. Phone permission prompts and microphone input were not fully tested on devices |
| Closed-tab push notifications | **Not built** |

## What breaks first at 100,000 fans

A single Node process holding every connection runs out of memory and CPU first, and a mass reconnect after a blip makes it worse. The database is not the first limit, because the match needs only one write per ball. The fix is several app instances sharing messages through Redis pub/sub, plus load shedding that protects the live feed first. The Redis path is built and tested locally. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for details.

## Next steps

- Verify Redis fan-out across live instances.
- Add closed-tab push notifications for wickets.
- Load test beyond 50 clients.

## AI usage log

- The project was built pair-programming with AI coding assistants. The scoring engine, 20 seeded match scripts, realtime layer and UI were generated with AI help, then audited and tested.
- AI-assisted audits found and fixed real bugs: moderation bypasses, a cleanup job that deleted balls from the match in progress, a 7-round-trip ball write that broke the 1-second target, an Ask answer that mixed two innings, and missing production AI keys.
- In the product, Gemini and Groq write commentary and screen chat. Ask uses the model only to choose a typed query, and the server computes every number.

## More documentation

[`ARCHITECTURE.md`](ARCHITECTURE.md) · [`openapi.yaml`](openapi.yaml) · [`AUDIT.md`](AUDIT.md) · [`STUDY_GUIDE.md`](STUDY_GUIDE.md) · [`WALKTHROUGH.md`](WALKTHROUGH.md) · [`PLAN.md`](PLAN.md)
