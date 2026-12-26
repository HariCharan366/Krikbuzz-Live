import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { ensureFirstBootSeed, seedDatabase } from '../src/db/seed.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Phase 1 Postgres contract tests (health, auth, RBAC, WS)', () => {
  const app = createApp();
  let adminPassword: string;
  let fanPassword: string;

  beforeAll(async () => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
    }
    if (!process.env.SEED_ADMIN_PASSWORD) {
      process.env.SEED_ADMIN_PASSWORD = `Adm_${crypto.randomBytes(12).toString('hex')}`;
    }
    if (!process.env.SEED_FAN_PASSWORD) {
      process.env.SEED_FAN_PASSWORD = `Fan_${crypto.randomBytes(12).toString('hex')}`;
    }
    adminPassword = config.seed.adminPassword ?? process.env.SEED_ADMIN_PASSWORD;
    fanPassword = config.seed.fanPassword ?? process.env.SEED_FAN_PASSWORD;

    // getPool()/runMigrations() enforces testGuard and refuses to run against production DB
    await runMigrations();
  });

  beforeEach(async () => {
    loginRateLimiter.reset();
    const pool = getPool();
    await pool.query('TRUNCATE TABLE predictions, leaderboard_scores, chat_messages, balls, users RESTART IDENTITY CASCADE');
    await seedDatabase();
  });

  afterAll(async () => {
    await closePool();
  });

  it('GET /api/health returns {"status":"ok"} and GET /api/health/db verifies SELECT 1', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });

    const dbRes = await request(app).get('/api/health/db');
    expect(dbRes.status).toBe(200);
    expect(dbRes.body).toEqual({ status: 'ok', db: 'ok' });
  });

  it('POST /api/auth/signup always creates a fan and ignores role in body, returning 400 on invalid input', async () => {
    const bad = await request(app).post('/api/auth/signup').send({
      email: 'bad-email',
      password: '123',
      name: '',
    });
    expect(bad.status).toBe(400);

    const ok = await request(app).post('/api/auth/signup').send({
      email: 'attacker@example.com',
      password: 'StrongPassword123!',
      name: 'Sneaky Fan',
      role: 'admin',
    });
    expect(ok.status).toBe(201);
    expect(ok.body.token).toBeTypeOf('string');
    expect(ok.body.user.role).toBe('fan');
    expect(ok.body.user.email).toBe('attacker@example.com');

    const dup = await request(app).post('/api/auth/signup').send({
      email: 'attacker@example.com',
      password: 'StrongPassword123!',
      name: 'Sneaky Fan',
    });
    expect(dup.status).toBe(409);
  });

  it('supports seeded admin/fan login, RBAC 401/403, and login 429 rate-limit', async () => {
    const noToken = await request(app).get('/api/auth/admin-check');
    expect(noToken.status).toBe(401);

    const fanLogin = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: fanPassword,
    });
    expect(fanLogin.status).toBe(200);
    expect(fanLogin.body.user.role).toBe('fan');

    const fanAdminTry = await request(app)
      .get('/api/auth/admin-check')
      .set('Authorization', `Bearer ${fanLogin.body.token}`);
    expect(fanAdminTry.status).toBe(403);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: config.seed.adminEmail,
      password: adminPassword,
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.user.role).toBe('admin');

    const adminCheck = await request(app)
      .get('/api/auth/admin-check')
      .set('Authorization', `Bearer ${adminLogin.body.token}`);
    expect(adminCheck.status).toBe(200);

    // Exhaust remaining login rate limit window
    loginRateLimiter.reset();
    for (let i = 0; i < config.loginRateLimitMax; i += 1) {
      const attempt = await request(app).post('/api/auth/login').send({
        email: config.seed.fanEmail,
        password: 'wrong-password',
      });
      expect(attempt.status).toBe(401);
    }
    const throttled = await request(app).post('/api/auth/login').send({
      email: config.seed.fanEmail,
      password: fanPassword,
    });
    expect(throttled.status).toBe(429);
  });

  it('serves WebSocket handshake on the HTTP server', async () => {
    const server = http.createServer(app);
    const hub = attachWebSocketHub(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected port');

    const frame = await new Promise<{ type: string; matchId: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo`);
      ws.on('message', (raw) => {
        ws.close();
        resolve(JSON.parse(String(raw)) as { type: string; matchId: string });
      });
      ws.on('error', reject);
    });

    expect(frame.type).toBe('connected');
    expect(frame.matchId).toBe('demo');

    await hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('first-boot ensureFirstBootSeed creates fan@krikbuzz.live and admin@krikbuzz.live from env vars only when users is empty', async () => {
    const pool = getPool();
    await pool.query('TRUNCATE TABLE predictions, leaderboard_scores, chat_messages, balls, matches, users RESTART IDENTITY CASCADE');

    const didSeed = await ensureFirstBootSeed();
    expect(didSeed).toBe(true);

    const fanRes = await request(app).post('/api/auth/login').send({
      email: 'fan@krikbuzz.live',
      password: fanPassword,
    });
    expect(fanRes.status).toBe(200);
    expect(fanRes.body.user.role).toBe('fan');

    const adminRes = await request(app).post('/api/auth/login').send({
      email: 'admin@krikbuzz.live',
      password: adminPassword,
    });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.user.role).toBe('admin');

    // Subsequent boot does not re-seed when users already exist
    const secondBoot = await ensureFirstBootSeed();
    expect(secondBoot).toBe(false);
  });
});
