import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { pool, tx } from '../db';
import { config } from '../config';
import { signToken, Role } from '../lib/auth';
import { AppError } from '../lib/errors';

export const usersRouter = Router();

const limiter = rateLimit({
  windowMs: 60_000, limit: 30,
  handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many requests, try again soon')),
});

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

const registerBody = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(72),
  role: z.enum(['customer', 'restaurant', 'rider']), // admin is created from env only
  lat: lat.optional(),
  lng: lng.optional(),
});

usersRouter.post('/api/auth/register', limiter, async (req, res) => {
  const b = registerBody.parse(req.body);
  const { rows } = await pool.query(
    `INSERT INTO users (role, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (email) DO NOTHING RETURNING id, role`,
    [b.role, b.email.toLowerCase(), await bcrypt.hash(b.password, 10), b.lat ?? null, b.lng ?? null],
  );
  if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
  res.status(201).json({ id: rows[0].id, role: rows[0].role, token: signToken(rows[0]) });
});

usersRouter.post('/api/auth/login', limiter, async (req, res) => {
  const b = z.object({ email: z.string(), password: z.string() }).parse(req.body);
  const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email=$1', [b.email.toLowerCase()]);
  const ok = rows[0] && (await bcrypt.compare(b.password, rows[0].password_hash));
  if (!ok) throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  res.json({ id: rows[0].id, role: rows[0].role, token: signToken(rows[0]) });
});

// Test hook for the evaluators. Exists only when EVAL_MODE=true.
const actorsBody = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(500),
  near: z.object({ lat, lng }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

usersRouter.post('/api/eval/actors', async (req, res) => {
  if (!config.evalMode) throw new AppError(404, 'NOT_FOUND', 'Eval mode is off');
  const b = actorsBody.parse(req.body);
  const result = await tx(async (c) => {
    const make = async (role: Role, n: number) => {
      const { rows } = await c.query(
        `INSERT INTO users (role, lat, lng, capacity)
         SELECT $1, $2, $3, $4 FROM generate_series(1, $5) RETURNING id, role, capacity`,
        [role, b.near.lat, b.near.lng, b.rider_capacity, n],
      );
      return rows.map((u) => ({ id: u.id, token: signToken(u), ...(role === 'rider' ? { capacity: u.capacity } : {}) }));
    };
    return {
      riders: await make('rider', b.riders),
      restaurants: await make('restaurant', b.restaurants),
      customers: await make('customer', b.customers),
    };
  });
  res.status(201).json(result);
});
