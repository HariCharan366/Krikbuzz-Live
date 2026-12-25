import { z } from 'zod';
import { AppError } from './error.js';

const matchIdSchema = z
  .string()
  .trim()
  .min(1, 'Match ID is required')
  .max(64, 'Match ID is too long')
  .regex(/^[a-zA-Z0-9_-]+$/, 'Match ID contains invalid characters');

export function parseMatchIdParam(rawId: string): string {
  const parsed = matchIdSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new AppError(400, parsed.error.issues[0]?.message ?? 'Invalid match ID');
  }
  return parsed.data;
}
