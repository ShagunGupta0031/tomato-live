import { Router } from 'express';
import { createHash } from 'crypto';
import { z } from 'zod';
import { pool, tx } from '../db';
import { auth, currentUser, User } from '../lib/auth';
import { AppError } from '../lib/errors';
import { bus, notifyOrder } from '../lib/events';
import { canMove, STATUSES, Status } from './stateMachine';

export const ordersRouter = Router();

const createBody = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    name: z.string().min(1).default('item'),
    qty: z.number().int().positive().default(1),
    price: z.number().nonnegative(),
  })).min(1).default([{ name: 'item', qty: 1, price: 100 }]),
  drop: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
});

export const toJson = (o: any) => ({
  id: o.id, status: o.status, total: Number(o.total), paid: o.paid,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
  items: o.items, drop: { lat: o.drop_lat, lng: o.drop_lng }, created_at: o.created_at,
});

// Only people connected to an order may see it.
export async function findOrderFor(id: string, user: User) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id=$1', [id]);
  const o = rows[0];
  const allowed = o && (user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id));
  if (!allowed) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  return o;
}

ordersRouter.post('/api/orders', auth('customer'), async (req, res) => {
  const key = req.header('Idempotency-Key');
  if (!key || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
  const b = createBody.parse(req.body);
  const user = currentUser(req);
  const hash = createHash('sha256').update(JSON.stringify(b)).digest('hex');

  const r = (await pool.query(`SELECT lat, lng FROM users WHERE id=$1 AND role='restaurant'`, [b.restaurant_id])).rows[0];
  if (!r) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  const drop = b.drop ?? { lat: (r.lat ?? 0) + 0.01, lng: r.lng ?? 0 };
  const total = b.items.reduce((sum, i) => sum + i.price * i.qty, 0);

  // The unique (customer_id, idem_key) rule stops duplicates, even for parallel requests.
  const inserted = await pool.query(
    `INSERT INTO orders (customer_id, restaurant_id, total, items, drop_lat, drop_lng, idem_key, request_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id, idem_key) DO NOTHING RETURNING *`,
    [user.id, b.restaurant_id, total, JSON.stringify(b.items), drop.lat, drop.lng, key, hash],
  );
  if (inserted.rows[0]) {
    res.status(201).json(toJson(inserted.rows[0]));
    return;
  }
  const old = (await pool.query('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [user.id, key])).rows[0];
  if (old.request_hash !== hash) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was used with a different body');
  res.status(200).json(toJson(old));
});

ordersRouter.get('/api/orders/:id', auth(), async (req, res) => {
  res.json(toJson(await findOrderFor(String(req.params.id), currentUser(req))));
});

ordersRouter.post('/api/orders/:id/status', auth(), async (req, res) => {
  const { status } = z.object({ status: z.enum(STATUSES) }).parse(req.body);
  const user = currentUser(req);
  const id = String(req.params.id);

  const order = await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id])).rows[0];
    const mine = o && (user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id));
    if (!mine) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

    const check = canMove(o.status as Status, status, user.role);
    if (check === 'illegal') throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${status}`);
    if (check === 'forbidden') throw new AppError(403, 'FORBIDDEN', 'Your role cannot make this change');
    if (status === 'ACCEPTED' && !o.paid) throw new AppError(409, 'PAYMENT_PENDING', 'Order is not paid yet');
    if (status === 'PICKED_UP' && !o.rider_id) throw new AppError(409, 'NO_RIDER', 'No rider assigned yet');

    const updated = (await c.query('UPDATE orders SET status=$2, updated_at=now() WHERE id=$1 RETURNING *', [id, status])).rows[0];
    if (status === 'READY') await c.query('INSERT INTO jobs (order_id) VALUES ($1)', [id]);
    if (status === 'DELIVERED' || status === 'CANCELLED') {
      if (o.rider_id) await c.query('UPDATE users SET active_orders = active_orders - 1 WHERE id=$1', [o.rider_id]);
      await c.query(`UPDATE offers SET status='cancelled' WHERE order_id=$1 AND status='pending'`, [id]);
    }
    return updated;
  });
  if (status === 'READY') bus.emit('job');
  notifyOrder(id);
  res.json(toJson(order));
});
