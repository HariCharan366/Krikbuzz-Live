# Krikbuzz Live — Morning Checklist

Everything below is ordered step-by-step for your manual cloud configuration, external checks, and final submission. **Do not commit secrets to git.**

---

## 1. Render Environment Variables (Names Only)

Confirm these environment variables in your Render dashboard (**Settings → Environment**). Required boot vars are already set from Phase 1; confirm or add the AI and optional scaling vars below:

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

### Optional Multi-Instance Scaling (Phase 7 G1)
- `REDIS_URL` — Leave **unset** for single-instance Render free tier (uses local in-process broadcast). Set only if provisioning Redis (Step 2).

*(Note: After saving any env var changes in Render, trigger **Manual Deploy → Deploy latest commit** or wait for automatic restart.)*

---

## 2. Optional Redis (G1) & Push Notifications Setup

- **Redis (`REDIS_URL`) — Optional for Free Single-Instance Render:**
  1. Single-instance Render Free works with `REDIS_URL` unset (`src/ws/pubsub.ts` uses `createLocalBroadcastBus()`).
  2. To test managed Redis Pub/Sub across multiple instances: create a free database on Upstash Redis (`https://upstash.com`), copy the TLS `rediss://...` URI, set `REDIS_URL` on Render / two local instances, and boot both pointing to the same `DATABASE_URL` + `REDIS_URL`.
- **Wicket Notifications:**
  - **Already built (no keys needed):** In-tab `"Enable Alerts"` button (`web/src/pages/MatchCentrePage.tsx`) uses the browser `Notification` API for live wickets while a tab is open.
  - **Closed-tab Background Web Push (not enabled):** Requires generating Web Push VAPID keys (`npx web-push generate-vapid-keys`), storing `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` + user push subscriptions in Postgres, and handling `push` events in `web/public/sw.js`. Currently marked **UNVERIFIED** (see Step 6).

---

## 3. UptimeRobot Monitors (Keep Free Render Instance Awake)

Create free HTTP monitors at `https://uptimerobot.com`:
1. **Primary Keep-Alive Monitor (Required):**
   - Type: `HTTP(s)`
   - URL: `https://krikbuzz-live-yaj1.onrender.com/api/health`
   - Monitoring Interval: `5 minutes`
   - Expected response: HTTP `200` with keyword `"status":"ok"`
2. **Database Health Monitor (Optional Secondary Check):**
   - Type: `HTTP(s)`
   - URL: `https://krikbuzz-live-yaj1.onrender.com/api/health/db`
   - Monitoring Interval: `5 minutes` (or `10 minutes`)
   - Expected response: HTTP `200` with keyword `"db":"ok"`

---

## 4. Run the 50-Client WebSocket Load Test Against the Live URL

Run from your local workspace once Render finishes deploying your latest commit and `GEMINI_API_KEY` / `GROQ_API_KEY` (optional) are active:

```bash
npm run loadtest -- https://krikbuzz-live-yaj1.onrender.com --clients=50 --duration=20
```

Record the printed summary (`connected`, `missing`, `duplicates`, `gaps`, `p95`, and `max` latency).

---

## 5. Final Live Verification Checklist

Run these checks right before submitting:

1. **Repo & Git Hygiene Check:**
   - Open `https://github.com/HariCharan366/Krikbuzz-Live` in an **incognito** window to confirm the repository is **Public**.
   - Verify `.env` is NOT present in GitHub (`git ls-files .env` is empty; only `.env.example` is tracked).
2. **Health & Summary Smoke Endpoints:**
   - Visit `https://krikbuzz-live-yaj1.onrender.com/api/health` → `{"status":"ok"}`.
   - Visit `https://krikbuzz-live-yaj1.onrender.com/api/health/db` → `{"status":"ok","db":"ok"}`.
   - Visit `https://krikbuzz-live-yaj1.onrender.com/api/matches/demo/summary` → JSON (`200`).
3. **Desktop Incognito Check:**
   - Open `https://krikbuzz-live-yaj1.onrender.com` in incognito.
   - Verify score advances automatically every ~2.5 s with `LIVE` indicator and commentary.
   - Test **Signup** (create a new fan user) and **Admin login** (`SEED_ADMIN_EMAIL` + your admin password) in another incognito profile; verify admin `+1 Ball` button works while fan users do not see/cannot call `/simulate`.
4. **Two Phones / Two Devices Interactive Test (`360 px` mobile layout):**
   - Phone 1 (logged in as Fan A) & Phone 2 (logged in as Fan B or Admin):
     - Confirm clean `360 px` mobile layout (no horizontal scroll).
     - Place an over prediction in **Pred (`Ov N`)** tab on Phone 1; wait for over transition -> check **Board** tab updates live on both phones.
     - Send a clean chat message -> appears instantly on Phone 2.
     - Send an abusive test word -> blocked with HTTP `422`.
     - Ask a grounded question in **Ask** (e.g. `"Who is the top scorer?"`) + test the **Voice** mic button on Android Chrome/Safari if supported.
     - Click **Enable Alerts** on Scoreboard banner and observe a live wicket notification when a wicket falls.
     - Turn on Airplane Mode briefly -> observe yellow **Offline mode** banner and PWA cached `/api/matches` / scorecard availability; turn network back on -> confirm yellow WS **Reconnecting...** recovers cleanly with zero missed balls.
5. **Run Live 50-Client Load Test:** Run the command in Step 4 and verify `0` missing balls and `< 1000 ms` delivery delay.

---

## 6. What Is Currently UNVERIFIED (Honest Status)

Everything below could not be verified autonomously on this Windows machine without your live cloud deployment, external paid/managed accounts, or interactive browser UI:

1. **Managed External Redis (`REDIS_URL`) Across Live Cloud Instances (`UNVERIFIED`):**
   - Verified locally with 2 HTTP/WS/Simulator instances connected to Supabase `krikbuzz_test` and an in-process RESP2 TCP Pub/Sub broker (`tests/redis.pubsub.test.ts`). Not verified against Upstash / managed cloud Redis on Render.
2. **Closed-Tab Server Web Push Notifications (`UNVERIFIED`):**
   - Requires VAPID public/private keys + push subscription table + background worker delivery, which were intentionally omitted without keys. Only open-tab browser `Notification` API wicket alerts are implemented.
3. **Interactive Browser Flows — PWA Offline Reload, `Notification` Prompt, Web Speech `Voice Ask`, Real `360 px` Phones, Two-Phone Sync (`UNVERIFIED`):**
   - TypeScript & Vite production bundles compiled cleanly (`web/public/sw.js`, `manifest.webmanifest`, `AskPanel.tsx`, `MatchCentrePage.tsx`), and local headless Vitest + 50-client WS loadtest + 10-min WS soak passed; interactive real-browser rendering and permissions require your check in Step 5.
4. **Live Render Deploy After Phase 7 Push + 50-Client Live Load Test (`UNVERIFIED` until Step 4–5 run):**
   - Live Render endpoints up through Phase 5 (`f2a5a3c`) and build pushes cleanly, while Phase 7 live verification on `https://krikbuzz-live-yaj1.onrender.com` and the 50-client live-URL load test should be confirmed once Render finishes building the latest commit.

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
