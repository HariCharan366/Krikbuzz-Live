import { Router } from 'express';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { requireAuth, requireRole, signToken, type AuthUser } from '../middleware/auth.js';
import { AppError } from '../middleware/error.js';
import { createLoginRateLimiter, loginRateLimiter } from '../middleware/rateLimit.js';
import type { DistributedRateStore } from '../ws/pubsub.js';

const BCRYPT_ROUNDS = 10;

const signupSchema = z.object({
  email: z.string().trim().email('Valid email is required'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().trim().min(1, 'Name is required').max(80),
});

const loginSchema = z.object({
  email: z.string().trim().email('Valid email is required'),
  password: z.string().min(1, 'Password is required').max(128),
});

export function createAuthRouter(options?: { rateStore?: DistributedRateStore }) {
  const router = Router();
  const limiter = options?.rateStore ? createLoginRateLimiter(options.rateStore) : loginRateLimiter;

router.post('/auth/signup', async (req, res) => {
  const input = signupSchema.parse(req.body);
  const email = input.email.toLowerCase();
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  const pool = getPool();
  try {
    // Role is hardcoded to 'fan' regardless of any role supplied in req.body
    const result = await pool.query<AuthUser>(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, 'fan')
       RETURNING id, email, name, role`,
      [email, passwordHash, input.name],
    );

    const user = result.rows[0];
    const token = signToken(user);
    res.status(201).json({ token, user });
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
      throw new AppError(409, 'Email already registered');
    }
    throw err;
  }
});

router.post('/auth/login', limiter.middleware, async (req, res) => {
  const input = loginSchema.parse(req.body);
  const email = input.email.toLowerCase();

  const pool = getPool();
  const result = await pool.query<AuthUser & { password_hash: string }>(
    `SELECT id, email, name, role, password_hash
     FROM users
     WHERE email = $1`,
    [email],
  );

  const row = result.rows[0];
  if (!row) {
    throw new AppError(401, 'Invalid email or password');
  }

  const valid = await bcrypt.compare(input.password, row.password_hash);
  if (!valid) {
    throw new AppError(401, 'Invalid email or password');
  }

  const user: AuthUser = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
  };
  const token = signToken(user);
  res.status(200).json({ token, user });
});

router.get('/auth/me', requireAuth, (req, res) => {
  res.status(200).json({ user: req.user });
});

router.get('/auth/admin-check', requireAuth, requireRole('admin'), (req, res) => {
  res.status(200).json({ status: 'ok', user: req.user });
});

  return router;
}

export const authRouter = createAuthRouter();
