import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { requireAuth, requireRole, signToken } from '../src/middleware/auth.js';
import { AppError, errorHandler } from '../src/middleware/error.js';
import { createRateLimiter } from '../src/middleware/rateLimit.js';
import { healthRouter } from '../src/routes/health.js';
import * as poolModule from '../src/db/pool.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('auth middleware, validation status codes, health routes, rate limiter, and WS hub', () => {
  beforeAll(() => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
    }
  });

  it('keeps GET /api/health returning 200 ok even if DB fails, while GET /api/health/db returns 503', async () => {
    const spy = vi.spyOn(poolModule, 'getPool').mockImplementation(() => {
      return {
        query: vi.fn().mockRejectedValue(new Error('DB connection refused')),
      } as unknown as ReturnType<typeof poolModule.getPool>;
    });

    try {
      const app = express();
      app.use('/api', healthRouter);

      const liveRes = await request(app).get('/api/health');
      expect(liveRes.status).toBe(200);
      expect(liveRes.body).toEqual({ status: 'ok' });

      const dbRes = await request(app).get('/api/health/db');
      expect(dbRes.status).toBe(503);
      expect(dbRes.body.status).toBe('error');
    } finally {
      spy.mockRestore();
    }
  });

  it('enforces 401 on missing/invalid bearer token and 403 on fan accessing admin route', async () => {
    const app = express();
    app.use(express.json());
    app.get('/admin', requireAuth, requireRole('admin'), (req, res) => {
      res.json({ ok: true, user: req.user });
    });
    app.use(errorHandler);

    const noAuth = await request(app).get('/admin');
    expect(noAuth.status).toBe(401);

    const badAuth = await request(app).get('/admin').set('Authorization', 'Bearer not-a-jwt');
    expect(badAuth.status).toBe(401);

    const fanToken = signToken({
      id: 2,
      email: 'fan@krikbuzz.live',
      name: 'Fan',
      role: 'fan',
    });
    const fanRes = await request(app).get('/admin').set('Authorization', `Bearer ${fanToken}`);
    expect(fanRes.status).toBe(403);

    const adminToken = signToken({
      id: 1,
      email: 'admin@krikbuzz.live',
      name: 'Admin',
      role: 'admin',
    });
    const adminRes = await request(app).get('/admin').set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.user.role).toBe('admin');
  });

  it('maps Zod validation failures to 400 and explicit AppError 422/409 accurately', async () => {
    const app = express();
    app.use(express.json());
    const bodySchema = z.object({ email: z.string().email() });
    app.post('/validate', (req, res) => {
      const parsed = bodySchema.parse(req.body);
      res.json(parsed);
    });
    app.post('/moderate', () => {
      throw new AppError(422, 'Blocked by moderation');
    });
    app.post('/conflict', () => {
      throw new AppError(409, 'Over locked');
    });
    app.use(errorHandler);

    const invalid = await request(app).post('/validate').send({ email: 'not-an-email' });
    expect(invalid.status).toBe(400);

    const badJson = await request(app)
      .post('/validate')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(badJson.status).toBe(400);

    const mod = await request(app).post('/moderate').send({});
    expect(mod.status).toBe(422);

    const conflict = await request(app).post('/conflict').send({});
    expect(conflict.status).toBe(409);
  });

  it('rate limits requests with 429 and Retry-After header', async () => {
    const limiter = createRateLimiter({
      windowMs: 10_000,
      max: 3,
      keyFn: () => 'test-key',
    });
    const app = express();
    app.post('/login', limiter.middleware, (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);

    for (let i = 0; i < 3; i += 1) {
      const res = await request(app).post('/login');
      expect(res.status).toBe(200);
    }
    const blocked = await request(app).post('/login');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('accepts WebSocket connection at /ws?matchId=demo and sends connected payload', async () => {
    const app = express();
    const server = http.createServer(app);
    const hub = attachWebSocketHub(server);

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    const msg = await new Promise<{ type: string; matchId: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo`);
      ws.on('message', (data) => {
        const parsed = JSON.parse(String(data)) as { type: string; matchId: string };
        ws.close();
        resolve(parsed);
      });
      ws.on('error', reject);
    });

    expect(msg.type).toBe('connected');
    expect(msg.matchId).toBe('demo');

    await hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
