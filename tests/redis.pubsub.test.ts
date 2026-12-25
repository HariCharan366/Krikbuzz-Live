import http from 'node:http';
import net from 'node:net';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { LlmClient } from '../src/ai/llm.js';
import { clearModerationCache } from '../src/ai/moderation.js';
import { createApp } from '../src/app.js';
import { runMigrations } from '../src/db/migrate.js';
import { getPool } from '../src/db/pool.js';
import { seedDatabase } from '../src/db/seed.js';
import { MatchSimulator } from '../src/engine/simulator.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import {
  createLocalBroadcastBus,
  createRedisBroadcastBus,
  type MatchBroadcastBus,
} from '../src/ws/pubsub.js';

interface RespBroker {
  port: number;
  close: () => Promise<void>;
}

/**
 * Minimal in-process RESP2 TCP Pub/Sub broker supporting redis@6.x handshake +
 * SUBSCRIBE / PUBLISH so multi-instance fan-out and single-leader lock can be
 * tested cleanly without an external Redis container.
 */
async function startInProcessRespBroker(): Promise<RespBroker> {
  const channelSubs = new Map<string, Set<net.Socket>>();
  const socketSubs = new Map<net.Socket, Set<string>>();
  const kvCounters = new Map<string, { val: number; expiresAt: number }>();

  function encodeBulk(value: string): string {
    return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  }

  function encodePush(parts: string[], trailingInt?: number): string {
    const total = parts.length + (trailingInt === undefined ? 0 : 1);
    let out = `*${total}\r\n`;
    for (const part of parts) out += encodeBulk(part);
    if (trailingInt !== undefined) out += `:${trailingInt}\r\n`;
    return out;
  }

  function parseCommands(buffer: Buffer): { commands: string[][]; rest: Buffer } {
    const commands: string[][] = [];
    let offset = 0;

    while (offset < buffer.length) {
      if (buffer[offset] !== 0x2a /* '*' */) {
        const nl = buffer.indexOf('\r\n', offset);
        if (nl === -1) break;
        const line = buffer.slice(offset, nl).toString('utf8').trim();
        if (line) commands.push(line.split(/\s+/));
        offset = nl + 2;
        continue;
      }

      const start = offset;
      const arrNl = buffer.indexOf('\r\n', offset);
      if (arrNl === -1) {
        offset = start;
        break;
      }
      const argCount = Number(buffer.slice(offset + 1, arrNl).toString('utf8'));
      offset = arrNl + 2;

      const args: string[] = [];
      let incomplete = false;
      for (let i = 0; i < argCount; i += 1) {
        if (offset >= buffer.length || buffer[offset] !== 0x24 /* '$' */) {
          incomplete = true;
          break;
        }
        const lenNl = buffer.indexOf('\r\n', offset);
        if (lenNl === -1) {
          incomplete = true;
          break;
        }
        const byteLen = Number(buffer.slice(offset + 1, lenNl).toString('utf8'));
        const dataStart = lenNl + 2;
        const dataEnd = dataStart + byteLen;
        if (buffer.length < dataEnd + 2) {
          incomplete = true;
          break;
        }
        args.push(buffer.slice(dataStart, dataEnd).toString('utf8'));
        offset = dataEnd + 2;
      }

      if (incomplete) {
        offset = start;
        break;
      }
      commands.push(args);
    }

    return { commands, rest: buffer.slice(offset) };
  }

  function cleanupSocket(sock: net.Socket): void {
    const subs = socketSubs.get(sock);
    if (subs) {
      for (const ch of subs) {
        channelSubs.get(ch)?.delete(sock);
      }
      socketSubs.delete(sock);
    }
  }

  const server = net.createServer((sock) => {
    let pending = Buffer.alloc(0);
    socketSubs.set(sock, new Set());

    sock.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const parsed = parseCommands(pending);
      pending = Buffer.from(parsed.rest);

      for (const args of parsed.commands) {
        const cmd = (args[0] ?? '').toUpperCase();
        if (cmd === 'HELLO') {
          sock.write("-ERR unknown command 'HELLO'\r\n");
        } else if (cmd === 'CLIENT') {
          sock.write('+OK\r\n');
        } else if (cmd === 'PING') {
          sock.write(args[1] ? encodeBulk(args[1]) : '+PONG\r\n');
        } else if (cmd === 'SUBSCRIBE') {
          const subs = socketSubs.get(sock)!;
          for (const ch of args.slice(1)) {
            subs.add(ch);
            let set = channelSubs.get(ch);
            if (!set) {
              set = new Set();
              channelSubs.set(ch, set);
            }
            set.add(sock);
            sock.write(encodePush(['subscribe', ch], subs.size));
          }
        } else if (cmd === 'UNSUBSCRIBE') {
          const subs = socketSubs.get(sock)!;
          const targets = args.length > 1 ? args.slice(1) : [...subs];
          for (const ch of targets) {
            subs.delete(ch);
            channelSubs.get(ch)?.delete(sock);
            sock.write(encodePush(['unsubscribe', ch], subs.size));
          }
        } else if (cmd === 'PUBLISH') {
          const ch = args[1] ?? '';
          const payload = args[2] ?? '';
          const listeners = channelSubs.get(ch);
          let delivered = 0;
          if (listeners) {
            const frame = encodePush(['message', ch, payload]);
            for (const subSock of listeners) {
              if (!subSock.destroyed) {
                subSock.write(frame);
                delivered += 1;
              }
            }
          }
          sock.write(`:${delivered}\r\n`);
        } else if (cmd === 'INCR') {
          const key = args[1] ?? '';
          const now = Date.now();
          const cur = kvCounters.get(key);
          const nextVal = !cur || (cur.expiresAt > 0 && now >= cur.expiresAt) ? 1 : cur.val + 1;
          const nextExp = !cur || (cur.expiresAt > 0 && now >= cur.expiresAt) ? 0 : cur.expiresAt;
          kvCounters.set(key, { val: nextVal, expiresAt: nextExp });
          sock.write(`:${nextVal}\r\n`);
        } else if (cmd === 'PEXPIRE') {
          const key = args[1] ?? '';
          const ms = Number(args[2] ?? 0);
          const cur = kvCounters.get(key);
          if (!cur) {
            sock.write(':0\r\n');
          } else {
            cur.expiresAt = Date.now() + ms;
            sock.write(':1\r\n');
          }
        } else if (cmd === 'PTTL') {
          const key = args[1] ?? '';
          const cur = kvCounters.get(key);
          if (!cur) {
            sock.write(':-2\r\n');
          } else if (cur.expiresAt <= 0) {
            sock.write(':-1\r\n');
          } else {
            const rem = cur.expiresAt - Date.now();
            if (rem <= 0) {
              kvCounters.delete(key);
              sock.write(':-2\r\n');
            } else {
              sock.write(`:${rem}\r\n`);
            }
          }
        } else if (cmd === 'QUIT') {
          sock.write('+OK\r\n');
          cleanupSocket(sock);
          sock.end();
        } else {
          sock.write('+OK\r\n');
        }
      }
    });

    sock.on('close', () => cleanupSocket(sock));
    sock.on('error', () => cleanupSocket(sock));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    async close() {
      for (const sock of socketSubs.keys()) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('G1 Redis Pub/Sub & single simulator leader across 2 local instances', () => {
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  });

  beforeEach(async () => {
    clearModerationCache();
    const pool = getPool();
    await pool.query("DELETE FROM chat_messages WHERE match_id = 'demo'");
    await pool.query("DELETE FROM balls WHERE match_id = 'demo'");
    await pool.query(
      "UPDATE matches SET current_cycle = 1, current_script_id = 'script-01', last_seq = 0 WHERE id = 'demo'",
    );
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it('defaults gracefully to local broadcast mode when REDIS_URL is unset', async () => {
    const localBus = createLocalBroadcastBus();
    expect(localBus.mode).toBe('local');
    await localBus.close();
  });

  it('elects one simulator leader, fans out ordered events, shares distributed rate limits, and handles Redis disconnect gracefully', async () => {
    const broker = await startInProcessRespBroker();
    cleanups.push(() => broker.close());

    const redisUrl = `redis://127.0.0.1:${broker.port}`;
    const busA: MatchBroadcastBus = await createRedisBroadcastBus(redisUrl);
    const busB: MatchBroadcastBus = await createRedisBroadcastBus(redisUrl);
    cleanups.push(() => busA.close());
    cleanups.push(() => busB.close());

    expect(busA.isHealthy()).toBe(true);
    expect(busB.isHealthy()).toBe(true);

    const allowModLlm: LlmClient = {
      isConfigured: (role) => role === 'moderation',
      complete: async () => ({ provider: 'groq', text: '{"blocked": false}' }),
    };

    const simA = new MatchSimulator({ tickIntervalMs: 60_000, lockRetryMs: 10_000 });
    const simB = new MatchSimulator({ tickIntervalMs: 60_000, lockRetryMs: 10_000 });
    cleanups.push(() => simA.stop());
    cleanups.push(() => simB.stop());

    const serverA = http.createServer();
    const serverB = http.createServer();
    const hubA = attachWebSocketHub(serverA, { broadcastBus: busA });
    const hubB = attachWebSocketHub(serverB, { broadcastBus: busB });
    cleanups.push(async () => {
      await hubA.close();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
    });
    cleanups.push(async () => {
      await hubB.close();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    });

    const appA = createApp({ simulator: simA, wsHub: hubA, llm: allowModLlm, rateStore: busA });
    const appB = createApp({ simulator: simB, wsHub: hubB, llm: allowModLlm, rateStore: busB });
    serverA.on('request', appA);
    serverB.on('request', appB);

    simA.onBallPersisted((ball) => {
      hubA.broadcastBall(ball);
    });
    simB.onBallPersisted((ball) => {
      hubB.broadcastBall(ball);
    });

    await Promise.all([
      new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve)),
    ]);

    // Start Instance A first, then Instance B: only one may hold the Postgres advisory lock
    await simA.start();
    await simB.start();
    expect(simA.leaderActive).toBe(true);
    expect(simB.leaderActive).toBe(false);

    const addrB = serverB.address();
    const portB = typeof addrB === 'object' && addrB ? addrB.port : 0;

    // Connect WebSocket client specifically to Instance B
    const clientB = new WebSocket(`ws://127.0.0.1:${portB}/ws?matchId=demo`);
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          if (clientB.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          clientB.once('close', () => resolve());
          clientB.close();
        }),
    );

    const receivedOnB: Array<{ type: string; seq?: number; message?: { text: string } }> = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WS client on Instance B timed out')), 5000);
      clientB.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          seq?: number;
          message?: { text: string };
        };
        receivedOnB.push(msg);
        if (msg.type === 'connected') {
          clearTimeout(timeout);
          resolve();
        }
      });
      clientB.on('error', reject);
    });

    // Instance A advances 2 live balls -> must reach client connected to Instance B in order via Redis
    await simA.stepMatch('demo', 2);

    const loginRes = await request(appA).post('/api/auth/login').send({
      email: process.env.SEED_FAN_EMAIL || 'fan@krikbuzz.live',
      password: process.env.SEED_FAN_PASSWORD!,
    });
    expect(loginRes.status).toBe(200);
    const token = loginRes.body.token as string;

    // Distributed rate limit across instances: 3 messages on Instance A + 2 on Instance B -> 6th on Instance B returns 429
    for (let i = 1; i <= 3; i += 1) {
      const resA = await request(appA)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ text: `Cross-node msg A${i}` });
      expect(resA.status).toBe(201);
    }
    for (let i = 4; i <= 5; i += 1) {
      const resB = await request(appB)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ text: `Cross-node msg B${i}` });
      expect(resB.status).toBe(201);
    }
    const sixthAcrossCluster = await request(appB)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ text: '6th message across cluster must hit shared 429!' });
    expect(sixthAcrossCluster.status).toBe(429);

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`Missing cross-instance events: ${JSON.stringify(receivedOnB)}`)),
        5000,
      );
      const timer = setInterval(() => {
        const ballSeqs = receivedOnB.filter((m) => m.type === 'ball').map((m) => m.seq);
        const hasChat = receivedOnB.some(
          (m) => m.type === 'chat' && m.message?.text === 'Cross-node msg A1',
        );
        if (ballSeqs.includes(1) && ballSeqs.includes(2) && hasChat) {
          expect(ballSeqs).toEqual([1, 2]);
          clearInterval(timer);
          clearTimeout(deadline);
          resolve();
        }
      }, 25);
    });

    // Simulate Redis disconnect: close broker mid-operation and confirm HTTP/WS stay responsive
    await broker.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(busA.isHealthy()).toBe(false);

    // Local fallback still handles matches read and increments cleanly without crashing
    const healthAfterRedisDrop = await request(appA).get('/api/matches');
    expect(healthAfterRedisDrop.status).toBe(200);
    await simA.stepMatch('demo', 1); // seq 3 still works cleanly locally via Postgres
  });
});
