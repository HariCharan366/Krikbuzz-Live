import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { loginRateLimiter } from '../src/middleware/rateLimit.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Phase 1 Postgres contract tests (health, auth, RBAC, WS)', () => {
  const app = createApp();

  beforeAll(async () => {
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

  it('GET /api/health returns {"status":"ok"}', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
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
      password: config.seed.fanPassword,
    });
    expect(fanLogin.status).toBe(200);
    expect(fanLogin.body.user.role).toBe('fan');

    const fanAdminTry = await request(app)
      .get('/api/auth/admin-check')
      .set('Authorization', `Bearer ${fanLogin.body.token}`);
    expect(fanAdminTry.status).toBe(403);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: config.seed.adminEmail,
      password: config.seed.adminPassword,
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
      password: config.seed.fanPassword,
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
});
