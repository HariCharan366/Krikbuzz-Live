# Krikbuzz Live — Morning Checklist

Everything below is ordered step-by-step for your manual cloud verification and final submission. **Do not commit secrets to git.**

---

## 1. Render Environment Variables (Names Only)

Confirm these environment variables in your Render dashboard (**Settings → Environment**). Required boot vars are already set; confirm or add the AI and optional scaling/CORS vars below:

### Core & Auth (Must stay set in Render `production`)
- `NODE_ENV` (`production`)
- `PORT` (`10000` or Render default)
- `TRUST_PROXY` (`1`)
- `DATABASE_URL` (Supabase **Supavisor Session Mode `:5432`** URL — never `:6543`)
- `DB_SCHEMA` (`public`)
- `DB_SSL` (`true`)
- `JWT_SECRET` (random 32+ char string)
- `JWT_EXPIRES_IN` (`7d`)
- `SEED_ADMIN_EMAIL`
- `SEED_ADMIN_PASSWORD`
- `SEED_ADMIN_NAME`
- `SEED_FAN_EMAIL`
- `SEED_FAN_PASSWORD`
- `SEED_FAN_NAME`

### AI Keys & Models (Free Tier — add in Render so live commentary batches, moderation, and Ask use AI)
- `GEMINI_API_KEY` (Google AI Studio free-tier key)
- `GEMINI_MODEL` (`gemini-3.5-flash-lite`)
- `GEMINI_RPM` (`10`)
- `GROQ_API_KEY` (Groq Console free-tier key)
- `GROQ_MODEL` (`openai/gpt-oss-20b`)
- `GROQ_RPM` (`10`)
- `LLM_TIMEOUT_MS` (`6000`)

### Optional Scaling, CORS & Load-Shed Tuning
- `REDIS_URL` — Leave **unset** for single-instance Render free tier (uses local in-process broadcast). Set only if provisioning Redis (Step 2).
- `CORS_ORIGIN` — Optional comma-separated extra allowed browser origins (defaults cleanly to same-host + `https://krikbuzz-live-yaj1.onrender.com`).
- `LOAD_SHED_LAG_MS` — Optional event-loop p95 lag threshold in ms (`250` default) before shedding non-critical `/ask`, `/summary`, `POST /chat`, `POST /reactions` with `503`.
- `LOG_FORMAT` — Optional (`json` automatically used when `NODE_ENV=production`).

*(Note: After saving any new env vars in Render, wait for the auto-restart or click **Manual Deploy → Deploy latest commit** and confirm the latest `main` commit hash is active in Render Events.)*

---

## 2. Optional Redis (G1) & Push Notifications Setup

- **Redis (`REDIS_URL`) — Optional for Free Single-Instance Render:**
  1. Single-instance Render Free works with `REDIS_URL` unset (`src/ws/pubsub.ts` uses `createLocalBroadcastBus()`).
  2. To prove managed Redis Pub/Sub across multiple live instances: create a free database on Upstash Redis (`https://upstash.com`), copy its TLS `rediss://...` URI into `REDIS_URL`, and boot two instances sharing `DATABASE_URL` + `REDIS_URL`.
- **Wicket Notifications:**
  - **Built-in (no keys needed):** In-tab `"Enable Alerts"` button (`web/src/pages/MatchCentrePage.tsx`) uses browser `Notification` API for live wickets while open.
  - **Closed-tab Background Web Push (omitted):** Would require generating VAPID keys (`npx web-push generate-vapid-keys`), storing user push subscriptions in Postgres, and handling `push` events in `web/public/sw.js`. Marked **UNVERIFIED** (Step 6).

---

## 3. UptimeRobot Monitors (Keep Free Render Instance Awake)

Create free HTTP monitors at `https://uptimerobot.com`:
1. **Primary Keep-Alive Monitor (Required):**
   - URL: `https://krikbuzz-live-yaj1.onrender.com/api/health`
   - Interval: `5 minutes`
   - Keyword / Status: HTTP `200`, `"status":"ok"`
2. **Database Health Monitor (Optional Secondary Check):**
   - URL: `https://krikbuzz-live-yaj1.onrender.com/api/health/db`
   - Interval: `5 minutes` (or `10 minutes`)
   - Keyword / Status: HTTP `200`, `"db":"ok"`

---

## 4. Run the 50-Client WebSocket Load Test Against the Live URL

Run from your local workspace once Render finishes deploying the latest commit:

```bash
npm run loadtest -- https://krikbuzz-live-yaj1.onrender.com --clients=50 --duration=20
```

Record `clientsConnected`, `missingDeliveries`, `duplicateDeliveries`, `seqGaps`, `persistToReceiveMs.p95`, and `persistToReceiveMs.max`.

---

## 5. Final Live Verification Checklist

1. **GitHub Visibility & Secret Hygiene:**
   - Open `https://github.com/HariCharan366/Krikbuzz-Live` in an **incognito** window and confirm it is **Public**.
   - Confirm `.env` is absent on GitHub (only `.env.example` exists).
2. **Live Endpoints Smoke Check (Render deployed commit):**
   - `GET /api/health` → `{"status":"ok"}`
   - `GET /api/health/db` → `{"status":"ok","db":"ok"}`
   - `GET /api/matches/demo/summary` → JSON (`200`)
   - `GET /api/matches/demo/insights` → JSON (`200`) with `winPct` and `keyMoments`
   - Login as admin (`SEED_ADMIN_EMAIL`) → `GET /api/metrics` returns live `wsConnections`, `broadcastLatencyMs`, `llmQueueDepth`.
3. **Desktop Incognito Check:**
   - Verify live score ticks automatically every ~2.5 s with `LIVE` indicator and animated boundary/wicket moments.
   - Switch Dark ↔ Light themes; inspect **Card** (SVG over chart, wagon wheel, batting/bowling scorecards, FoW, partnerships) and **Insights** (win probability, formula, key moments, AI summary).
   - Sign up as a new fan account (`fan` role forced), confirm admin `+1 Ball` only appears for admin login.
4. **Two Phones / Two Devices Interactive Test (`360 px` mobile layout):**
   - Phone 1 (Fan A) & Phone 2 (Fan B):
     - Confirm clean `360 px` layout (zero horizontal scrolling across all 7 tabs & both themes).
     - React with 🔥/👏 on a ball -> live reaction count updates on Phone 2.
     - Place an over prediction -> verify lock at 1st ball, settlement after over, **Fan of the Over** badge, streak & accuracy % on **Board**.
     - Send clean chat + verify abusive test word returns `422` + verify `<script>alert(1)</script>` displays harmlessly as text.
     - Test **Ask** + **Voice** mic button if supported by browser.
     - Enable **Wicket Browser Alerts** (`Notification` prompt) + toggle Airplane Mode briefly to observe offline banner, cached scorecard, and automatic **Catch Up** summary banner on reconnect.
5. **Run Step 4 Live Load Test** (`50` clients against Render URL).

---

## 6. What Is Currently UNVERIFIED (Honest Status)

1. **Managed Cloud Redis (`REDIS_URL`) Across Multi-Node Render Instances (`UNVERIFIED`):** Verified locally with 2 HTTP/WS/Simulator instances + in-process RESP2 TCP broker (`tests/redis.pubsub.test.ts`), not against Upstash / live multi-node Render.
2. **Closed-Tab Background Web Push Notifications (`UNVERIFIED`):** Requires VAPID keys + subscription table + service-worker push handler (only open-tab `Notification` API is implemented).
3. **Interactive Real-Phone Browser Session Flows (`UNVERIFIED`):** Touch interaction across two physical phones, real mobile `Notification` permissions, Voice Ask mobile mic, and Airplane Mode PWA offline reload need manual checking in Step 5.
4. **50-Client Live-URL Load Test (`UNVERIFIED` until Step 4 run):** Local 50-client test passed (`0` missing, `p95=434 ms`), while hitting the public Render URL from your network runs in Step 4.

---

## 7. Submission Form Copy-Paste Text

### Repository URL
```text
https://github.com/HariCharan366/Krikbuzz-Live
```

### Live Deployed URL
```text
https://krikbuzz-live-yaj1.onrender.com
```

### 3-Line Project Description (`429` characters — limit `600`)
```text
Krikbuzz Live is a real-time T20 cricket match centre built with TypeScript, Express 5, WebSockets (`ws`), React 19, and PostgreSQL.
It pairs a deterministic scoring engine and gap-free WebSocket replay (`?since=`) with live over predictions, multilingual-moderated chat, and batched AI commentary.
Ask the Match restricts Gemini/Groq to typed server queries with numeric grounding checks so no cricket stat is ever hallucinated.
```
