const SENSITIVE_KEY_PATTERN =
  /password|secret|token|authorization|apikey|api_key|databaseurl|connectionstring/i;

export type LogLevel = 'info' | 'warn' | 'error';

export function sanitizeLogMeta(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogMeta(item, depth + 1));
  }
  if (typeof value === 'object') {
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        cleaned[key] = '[REDACTED]';
      } else {
        cleaned[key] = sanitizeLogMeta(val, depth + 1);
      }
    }
    return cleaned;
  }
  return String(value);
}

export function formatStructuredLog(
  level: LogLevel,
  component: string,
  msg: string,
  meta?: Record<string, unknown>,
  asJson: boolean = process.env.NODE_ENV === 'production' || process.env.LOG_FORMAT === 'json',
): string {
  const safeMeta = meta ? (sanitizeLogMeta(meta) as Record<string, unknown>) : undefined;
  const record = {
    ts: new Date().toISOString(),
    level,
    component,
    msg,
    ...(safeMeta && Object.keys(safeMeta).length > 0 ? { meta: safeMeta } : {}),
  };

  if (asJson) {
    return JSON.stringify(record);
  }
  const suffix = safeMeta && Object.keys(safeMeta).length > 0 ? ` ${JSON.stringify(safeMeta)}` : '';
  return `[${component}] ${msg}${suffix}`;
}

export const logger = {
  info(component: string, msg: string, meta?: Record<string, unknown>) {
    console.log(formatStructuredLog('info', component, msg, meta));
  },
  warn(component: string, msg: string, meta?: Record<string, unknown>) {
    console.warn(formatStructuredLog('warn', component, msg, meta));
  },
  error(component: string, msg: string, meta?: Record<string, unknown>) {
    console.error(formatStructuredLog('error', component, msg, meta));
  },
};
