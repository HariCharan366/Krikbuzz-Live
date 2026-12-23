import { describe, expect, it } from 'vitest';
import {
  assertAuthPayloadShape,
  assertStrictlyIncreasingBalls,
  deriveSmokePassword,
  parseLiveSmokeUrl,
} from '../scripts/live-smoke.js';
import type { BallRecord } from '../src/engine/types.js';

describe('scripts/live-smoke helpers', () => {
  it('parses CLI base URL cleanly with trailing slashes removed', () => {
    expect(parseLiveSmokeUrl([])).toBe('http://localhost:3000');
    expect(parseLiveSmokeUrl(['https://krikbuzz-live-yaj1.onrender.com/'])).toBe(
      'https://krikbuzz-live-yaj1.onrender.com',
    );
    expect(parseLiveSmokeUrl(['--url=http://127.0.0.1:4000///'])).toBe('http://127.0.0.1:4000');
  });

  it('derives a deterministic strong password without hardcoding credentials', () => {
    const pw = deriveSmokePassword('https://example.com');
    expect(pw.length).toBeGreaterThanOrEqual(16);
    expect(pw).toBe(deriveSmokePassword('https://example.com'));
    expect(pw).not.toBe(deriveSmokePassword('https://other.com'));
  });

  it('validates auth payload structure and rejects unexpected role escalation', () => {
    const valid = assertAuthPayloadShape(
      {
        token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOjF9.signature_part',
        user: { id: 7, email: 'smoke-fan@krikbuzz.live', name: 'Smoke Fan', role: 'fan' },
      },
      'smoke-fan@krikbuzz.live',
      'fan',
    );
    expect(valid.userId).toBe(7);

    expect(() =>
      assertAuthPayloadShape(
        {
          token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOjF9.signature_part',
          user: { id: 7, email: 'smoke-fan@krikbuzz.live', name: 'Smoke Fan', role: 'admin' },
        },
        'smoke-fan@krikbuzz.live',
        'fan',
      ),
    ).toThrow(/role="fan"/);
  });

  it('validates strictly increasing seq order on balls?since=', () => {
    const sample = (seq: number): BallRecord => ({
      id: seq,
      seq,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      deliveryInOver: 1,
      runsOffBat: 1,
      extrasType: 'none',
      extrasRuns: 0,
      isWicket: false,
      wicketKind: null,
      dismissedBatter: null,
      striker: 'A',
      nonStriker: 'B',
      bowler: 'C',
      scriptId: 'script-01',
      ballKey: `1:1:${seq}`,
      commentary: null,
      commentarySource: 'pending',
      createdAt: new Date().toISOString(),
    });

    expect(() => assertStrictlyIncreasingBalls([sample(10), sample(11)], 9)).not.toThrow();
    expect(() => assertStrictlyIncreasingBalls([sample(10), sample(10)], 9)).toThrow(/out of order/);
    expect(() => assertStrictlyIncreasingBalls([], 9)).toThrow(/got 0/);
  });
});
