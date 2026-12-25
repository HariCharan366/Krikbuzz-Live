# Krikbuzz Live — Tomorrow's Final Verification & Submission Handoff

Everything below lists what remains **UNVERIFIED** or manual-only before your final submission, ordered step by step with exact commands.

---

## 0. Mandatory Credential Rotation & Approval Before Deploying

1. **Rotate Exposed Seed Passwords (from commit `59ac0a4`):**
   In **Render Dashboard → Environment**, update `SEED_ADMIN_PASSWORD`, `SEED_FAN_PASSWORD`, and `JWT_SECRET` (new random values, never saved to git/docs).
2. **Confirm AI Keys Are Set:** Ensure `GEMINI_API_KEY` and `GROQ_API_KEY` are configured in Render so chat moderation can verify clean messages (`201`) instead of returning fail-closed `503`. Confirm `GEMINI_MODEL` matches a live enabled model (e.g., `gemini-2.5-flash` or `gemini-2.5-flash-lite`) if the default model returns 404/quota errors on your billing tier.
3. **Clean Synthetic Smoke-Test Data From Production (`smoke-fan@krikbuzz.live`):**
   Always run the read-only dry-run first, inspect the exact IDs proposed for deletion, and only then apply inside a serializable transaction with a reversible local backup written under gitignored `./tmp/`:

```bash
# Step A (Read-Only): inspect exact rows on production public schema
NODE_ENV=production DB_SCHEMA=public npx tsx scripts/cleanup-smoke-data.ts --dry-run

# Step B (Requires explicit confirmation flags): deletes ONLY verified smoke-fan@krikbuzz.live rows & saves reversible backup
NODE_ENV=production DB_SCHEMA=public ALLOW_PROD_CLEANUP=1 npx tsx scripts/cleanup-smoke-data.ts --apply --confirm-production

# Optional Step C (Reversible rollback if needed):
# NODE_ENV=production DB_SCHEMA=public ALLOW_PROD_CLEANUP=1 npx tsx scripts/cleanup-smoke-data.ts --restore tmp/<backup-file>.json --confirm-production
```

4. **Review & Push Local Commits (`git push origin main`):** Because pushing to `main` deploys Render automatically, push once you are ready for the hardened build to go live.

---

## 1. Final Automated Live Checks (Run After Pushing)

Run from the repository root (`krikbuzz-live`) against the deployed Render URL:

```bash
# 1. Verify health endpoints
curl https://krikbuzz-live-yaj1.onrender.com/api/health
curl https://krikbuzz-live-yaj1.onrender.com/api/health/db

# 2. Verify ball stream invariants (no seq gaps, no duplicates, <= 6 legal balls/over)
npm run verify:live -- https://krikbuzz-live-yaj1.onrender.com

# 3. Full end-to-end contract smoke test (auth, balls, WS, predictions 201/409, chat 201/422/429, Ask, RBAC 401/403)
npm run smoke:live -- https://krikbuzz-live-yaj1.onrender.com

# 4. Final 50-client calibrated WebSocket load test
npm run loadtest -- https://krikbuzz-live-yaj1.onrender.com --clients=50 --duration=20
```

Record the final `loadtest` output (`clientsConnected`, `missingDeliveries`, `duplicateDeliveries`, `seqGaps`, `persistToReceiveMs.p95`, `sentToReceiveMs.p95`) in case the evaluator asks during the 20-minute walkthrough.

---

## 2. Two-Phone / Incognito Interactive Test (`UNVERIFIED` Until Manual Session)

Open `https://krikbuzz-live-yaj1.onrender.com` on **one desktop incognito browser** (logged in as `SEED_ADMIN_EMAIL` or a fan) and **one mobile phone** (signed up as a fresh fan account):

1. **Mobile `360 px` Layout & Themes:**
   - Scroll through the Home Broadcast Dashboard and all 7 Live Match Centre tabs (`Overview`, `Scorecard`, `Commentary`, `Predictions`, `Leaderboard`, `Fan Chat`, `Ask AI`), test the mobile sticky bottom navigation bar, and toggle Dark ↔ Light theme; verify crisp typography and zero horizontal scrolling.
2. **Real-Time Ball Sync & Boundary Animations:**
   - Watch both screens tick simultaneously every `~2.5 s` (`LIVE` status, wicket/boundary pulse, commentary line arriving smoothly under each delivery).
3. **Reactions, Predictions & Fan of the Over:**
   - React with 🔥/👏 on Phone 1 and see the counter increment live on Desktop/Incognito.
   - Place a prediction (`0-5`, `6-10`, `11+`), observe the over lock immediately on the 1st ball of that over, and see live points + `currentStreak` + `accuracyPct` + **Fan of the Over** badge settle after over completion.
4. **Chat, Moderation (`422`), XSS Safety & Rate Limit (`429`):**
   - Send `<script>alert(1)</script>` cleanly and confirm it renders purely as plain text.
   - Send an abusive test phrase (`422`) and observe fast block without blocking normal chat; tap 6 messages quickly to confirm the 6th returns `429`.
5. **Ask the Match & Voice Input:**
   - Ask `"What is the current score?"` and `"Who is the best bowler?"`, tap the **Voice** mic button (on supported mobile Chrome/Safari), and test `"What is the weather?"` refusal.
6. **PWA Offline Scorecard, Catch-Up Banner & In-Tab Wicket Alerts:**
   - Tap `"Enable Alerts"` and accept the mobile browser notification permission prompt (`Notification` API).
   - Enable **Airplane Mode** for `20–30 s`, reload or inspect cached scorecard (`web/public/sw.js` offline fallback banner), then turn Airplane Mode back off and confirm seamless WS reconnect + the **Catch Up** summary banner showing missed runs/wickets.
7. **Admin-Only Check (Incognito Desktop):**
   - Log in with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` and confirm `+1 Ball` works and `GET /api/metrics` returns live telemetry, while normal fan accounts cannot trigger `/simulate`.

---

## 3. Infrastructure & Public Repo Hygiene

1. **UptimeRobot Keep-Alive (`https://uptimerobot.com`):**
   - Ensure HTTP monitor on `https://krikbuzz-live-yaj1.onrender.com/api/health` is active every `5 minutes` so Render Free does not spin down during grading.
2. **GitHub Public Incognito Audit:**
   - Open `https://github.com/HariCharan366/Krikbuzz-Live` in incognito and confirm the repository is **Public**, `.env` is absent, and `.env.example` documents all variables.

---

## 4. What Remains `UNVERIFIED` (Honest Record)

1. **Two-Phone Touch Walkthrough & Real Device Browser APIs (`UNVERIFIED`):** Physical two-device interaction, real mobile browser `Notification` permission prompts, Voice Ask hardware microphone transcription, and manual Airplane Mode offline PWA reload (Step 2 above).
2. **Managed Cloud Redis Pub/Sub (`REDIS_URL` Multi-Instance on Render — `UNVERIFIED`):** Multi-instance G1 fan-out (`src/ws/pubsub.ts`) is **verified locally** across 2 server processes via an in-process RESP2 broker sharing `krikbuzz_test` advisory locks (`tests/redis.pubsub.test.ts`), not against Upstash Cloud Redis on two live Render dynos. *(Render Free single instance safely runs with `REDIS_URL` unset using the local broadcast bus.)*
3. **Closed-Tab Background Web Push (`UNVERIFIED`):** In-tab browser `Notification` wicket alerts are implemented; background push while the browser tab/app is completely closed would require VAPID keys (`web-push`), subscription storage in Postgres, and a `push` listener in `web/public/sw.js`.

---

## 5. Submission Form Copy-Paste Text

- **Repository URL:** `https://github.com/HariCharan366/Krikbuzz-Live`
- **Live Deployed URL:** `https://krikbuzz-live-yaj1.onrender.com`
- **3-Line Project Description (`434` characters — strictly under `600`, verified features only):**

```text
Krikbuzz Live is a real-time T20 cricket match centre built with TypeScript, Express 5, WebSockets (`ws`), React 19, and PostgreSQL.
It delivers live ball feeds via gap-free `?since=` replay, transactional over predictions with a live leaderboard, and rate-limited EN/HI/TE moderated chat.
Gemini 25-ball cached commentary runs off the hot path while Ask the Match restricts LLMs to typed server queries with numeric grounding checks.
```
