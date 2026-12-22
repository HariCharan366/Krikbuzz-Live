# Krikbuzz Live — Grader Audit Report (Part 1)

**Audit Scope:** Full skeptical verification of M1–M7, G1, G2, bonus features, and adversarial break-tests 1–10 against the hiring challenge brief.  
**Rule Applied:** No prior `"VERIFIED"` claims were trusted; every test, loadtest, failure drill, security check, and Lighthouse audit was freshly executed against `krikbuzz_test` (automated tests) or `krikbuzz_dev` (local daemon on port `3097`). Schema `"public"` was never written locally.

---

## Executive Scorecard

### 10 Adversarial Break-Test Items

| # | Audit Item | Baseline Run Status | Remediation Commit | Re-Verified Status | Proving Command / Evidence |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Contract: paths, fields, status codes, signup ignores `role`, `/ws` `ball` + monotonic `seq`, `/balls?since=` ascending | `VERIFIED` | — | `VERIFIED` | `npx vitest run tests/auth.contract.test.ts tests/matches.contract.test.ts tests/predictions.test.ts tests/chat.commentary.contract.test.ts tests/summary.test.ts` |
| 2 | Scoreboard: wides/no-balls non-legal, `MM.B` overs, RR exact; property-test random innings vs independent calculator | `VERIFIED` (added 50-seed random match property suite) | `1f7cfea` | `VERIFIED` | `npx vitest run tests/scoring.test.ts tests/audit.scoring.property.test.ts` (50 randomized 2-innings T20 matches match independent rules) |
| 3 | Realtime: 50 WS clients `< 1 s`, 0 missing/dups/gaps + concurrent reconnect during live replay | `VERIFIED` (enhanced 20-client concurrent reconnect) | `e1dd3ac` | `VERIFIED` | `scripts/loadtest.ts` vs `127.0.0.1:3097` (`50/50` clients, `0` missing, `p95=44 ms`, `max=44 ms`); `npx vitest run tests/ws.reconnect.test.ts` (`5/5` passed) |
| 4 | Predictions: duplicate `409`, started-over `409`, **20-request concurrency race**, `10/3/0` idempotent points, leaderboard ordering | `VERIFIED` (added 20-way race test) | `1f7cfea` | `VERIFIED` | `tests/audit.security-and-races.test.ts` ("Item 4 Race": 20 concurrent requests -> strictly `1x 201`, `19x 409`, `1` DB row); `npx vitest run tests/predictions.test.ts` (`2/2` passed) |
| 5 | Chat: 6th msg in 10 s -> `429`; English/Hindi/Telugu Latin abuse -> `422` even when LLM down; XSS script tag plain text | **`FAILED`** (`"fuckkkk"` & spaced `"f u c k"` bypassed blocklist) | `519b027` | `VERIFIED` | `src/ai/moderation.ts` now collapses stretched & spaced obfuscations; `tests/audit.security-and-races.test.ts` ("Item 5") + `tests/moderation.test.ts` (`3/3`) |
| 6 | AI Grounding: 30 questions (factual + unanswerable + injection), numeric check vs DB, non-blocking commentary on hung LLM | `VERIFIED` (+ raised Gemini JSON `maxOutputTokens` floor) | `519b027`, `1f7cfea` | `VERIFIED` | `tests/audit.security-and-races.test.ts` ("Item 6": 30/30 grounded against malicious & offline LLMs; 4s hung commentary delivered WS `ball` frame `< 200 ms`) |
| 7 | Roles & Auth: fan `/simulate` `403`, missing token `401`, tampered/expired/invalid-role JWT `401`, login rate limit `429` | `VERIFIED` | `1f7cfea` | `VERIFIED` | `tests/audit.security-and-races.test.ts` ("Item 7") + `tests/auth.contract.test.ts` (`4/4`) |
| 8 | Failure Drills: kill Postgres advisory lock backend, restart handoff, 2 instances strictly 1 leader, continuous `seq`, no crash | `VERIFIED` (added `pg_terminate_backend` drill) | `1f7cfea` | `VERIFIED` | `tests/audit.security-and-races.test.ts` ("Item 8": `pg_terminate_backend(pid)` triggers recovery + continuous monotonic `seq`); `tests/redis.pubsub.test.ts` (`2/2`) |
| 9 | Security Basics: SQLi safe, `bcrypt` hashing, no secrets in logs, >100 KB body, CORS, security headers | **`FAILED`** (`x-powered-by: Express` exposed; security headers & CORS missing; >100 KB returned `500` instead of `413`) | `1f7cfea` | `VERIFIED` | Disabled `x-powered-by`, added `nosniff`/`DENY`/`Referrer-Policy`/`Permissions-Policy`, allowlist CORS, and `413` handler; `tests/audit.security-and-races.test.ts` ("Item 9") |
| 10 | Frontend: Chrome Lighthouse accessibility/mobile `360 px`, keyboard nav, `aria-live`, loading/empty/error/reconnecting, contrast | **PARTIAL** (Lighthouse `/` scored 100/100, secondary inputs used low-contrast `text-slate-500`) | `e1dd3ac` | `VERIFIED` (build + Lighthouse 100/100; mobile device touch check `UNVERIFIED` manually) | `npx lighthouse http://127.0.0.1:3097 --only-categories=accessibility,best-practices --chrome-flags="--headless=new --no-sandbox --window-size=360,800"` -> Accessibility `100`, Best Practices `100`; UI contrast raised to `slate-400` |

---

### Requirements Checklist Summary (M1–M7, G1, G2, Bonus)

| Requirement | Status | Basis |
| :--- | :--- | :--- |
| **M1 Auth & Roles** | `VERIFIED` | `tests/auth.contract.test.ts` (4/4), `tests/auth.unit.test.ts` (5/5), `tests/audit.security-and-races.test.ts` (Item 7) |
| **M2 Live Feed & Simulator** | `VERIFIED` | `tests/scoring.test.ts` (6/6), `tests/audit.scoring.property.test.ts` (50 randomized matches), `tests/matches.contract.test.ts` (2/2), `tests/audit.security-and-races.test.ts` (Item 8) |
| **M3 Realtime & Replay** | `VERIFIED` | `tests/ws.reconnect.test.ts` (5/5 including 20-client concurrent live replay), `scripts/loadtest.ts` (`50/50` clients, `0` missing, `p95=44 ms`) |
| **M4 Predictions & Leaderboard** | `VERIFIED` | `tests/predictions.test.ts` (2/2), `tests/audit.security-and-races.test.ts` (20-request concurrency race `1x 201, 19x 409`) |
| **M5 Chat & Moderation** | `VERIFIED` | `tests/chat.commentary.contract.test.ts`, `tests/moderation.test.ts` (3/3), `tests/audit.security-and-races.test.ts` (EN/HI/TE obfuscated blocklist + XSS plain text + `429`) |
| **M6 AI Commentary & Ask** | `VERIFIED` | `tests/ask.test.ts` (3/3), `tests/chat.commentary.contract.test.ts`, `tests/audit.security-and-races.test.ts` (30-question grounding + 4s hung commentary non-blocking check) |
| **M7 UI Quality & Accessibility** | `VERIFIED` | `web` TypeScript/Vite build + Chrome Lighthouse `13.9.1` Accessibility `100` / Best Practices `100` at `360x800` |
| **G1 Redis Pub/Sub Multi-Instance** | `VERIFIED` (local) / `UNVERIFIED` (cloud Redis) | `tests/redis.pubsub.test.ts` (2/2 against local RESP2 broker + 2 simulator/WS instances). Managed cloud `REDIS_URL` requires external provisioning |
| **G2 Innings Summary (3 Highlights)** | `VERIFIED` | `tests/summary.test.ts` (4/4) + live `GET /api/matches/demo/summary` returned HTTP `200` |
| **Bonus (PWA, Wicket Alerts, Voice Ask)** | `VERIFIED` (build) / `UNVERIFIED` (device prompts) | `web/public/sw.js`, `manifest.webmanifest`, `AskPanel.tsx`, `MatchCentrePage.tsx` build & deploy (`200`); closed-tab VAPID Web Push omitted (`UNVERIFIED`) |

---

## Baseline Failures Discovered & How They Were Fixed

1. **Moderation Obfuscation Gap (`src/ai/moderation.ts`, fixed in commit `519b027`):**
   - **Baseline failure:** `"fuckkkk"` (trailing repetition > 2 chars collapsed via `$1$1` to `"fuckk"`) and space-separated obfuscations (`"f u c k you"`) returned `blocked: false` when the LLM was down.
   - **Fix:** Collapsed isolated spaced letters (`/\b(?:[a-z]\s+){3,}[a-z]\b/g`), added single-letter repeat collapsing (`replace(/([a-z])\1+/g, '$1')`), expanded Latin Hindi/Telugu slur list (`chutiyapa`, `bhosadike`, `bhosdika`, `gaand`, `haramkhor`, `lanjalu`, `dengeyi`, etc.), and ensured Gemini fallback uses >= 512 JSON output tokens.
2. **HTTP Security Headers, CORS & Oversized Body Error (`src/app.ts`, `src/middleware/error.ts`, `src/config.ts`, fixed in commit `1f7cfea`):**
   - **Baseline failure:** Express sent `X-Powered-By: Express`, lacked `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `CORS` headers, and returned **`500 Internal server error`** on payloads > 100 KB instead of `413`.
   - **Fix:** Disabled `x-powered-by`, added strict security headers, added allowlist CORS middleware (`CORS_ORIGIN`, same-host, production URL, dev localhost) omitting `Access-Control-Allow-Origin` for untrusted origins, and handled Express `entity.too.large` (`413`) cleanly.
3. **Secondary Dark-Theme Input Contrast (`web/src/`, fixed in commit `e1dd3ac`):**
   - **Finding:** While initial `/` Lighthouse Accessibility scored `100`, secondary tabs (`Chat`, `Ask`, `Sign in`, empty states in `Scoreboard`) used `text-slate-500` / `placeholder:text-slate-500` (~3.8:1–4.4:1 on dark panels).
   - **Fix:** Raised muted secondary text and placeholder classes to `slate-400` (`>= 6.4:1`) and added a 20-client concurrent mid-match reconnect test in `tests/ws.reconnect.test.ts`.

---

## Fresh Post-Fix Verification Command Output Summary

- `npm run typecheck && npm run build && npm test`:
  - **`15` test files passed (`15/15`), `58` tests passed (`58/58`)**, `0` failures, `0` skipped.
- **50-Client Local Load Test (`npx tsx scripts/loadtest.ts http://127.0.0.1:3097 --clients=50 --duration=12`):**
  - `clientsConnected`: `50 / 50`, `liveBallsObserved`: `5` (`seq 247..251`), `missingDeliveries`: `0`, `duplicateDeliveries`: `0`, `seqGaps`: `0`, `persistToReceiveMs`: `{ p50: 0, p95: 44, max: 44 }`, `fanoutSpreadMs`: `{ p50: 1, p95: 1, max: 1 }`.
- **Chrome Headless Lighthouse (`13.9.1`, Mobile `360x800`):**
  - `accessibility`: `100`, `bestPractices`: `100`, `LIGHTHOUSE_ISSUES: []`.
