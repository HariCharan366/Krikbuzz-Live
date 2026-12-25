import { config } from '../config.js';

/**
 * Validates HTTP CORS and WebSocket Upgrade Origin headers consistently.
 * Non-browser clients (curl, server scripts) omit Origin and are permitted.
 */
export function isOriginAllowed(origin: string | undefined, reqHost?: string | null): boolean {
  if (!origin) return true;
  if (config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    if (reqHost && parsed.host === reqHost) {
      return true;
    }
    if (origin === 'https://krikbuzz-live-yaj1.onrender.com') {
      return true;
    }
    if (
      config.nodeEnv !== 'production' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
