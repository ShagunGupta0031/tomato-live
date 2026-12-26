import { Router } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { auth, currentUser } from '../lib/auth';
import { AppError } from '../lib/errors';
import { notifyOrder } from '../lib/events';
import { toJson } from './orders';

export const ridersRouter = Router();

function ownId(req: Parameters<typeof currentUser>[0]) {
  const id = String(req.params.id);
  if (currentUser(req).id !== id) throw new AppError(403, 'FORBIDDEN', 'You can only act as yourself');
  return id;
}

ridersRouter.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  const id = ownId(req);
  const p = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).parse(req.body);
  // One row per rider, overwritten on every ping, so the table never grows.
  await pool.query(
    `INSERT INTO rider_locations (rider_id, lat, lng) VALUES ($1,$2,$3)
     ON CONFLICT (rider_id) DO UPDATE SET lat=$2, lng=$3, updated_at=now()`,
    [id, p.lat, p.lng],
  );
  const { rows } = await pool.query(`SELECT id FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')`, [id]);
  rows.forEach((o) => notifyOrder(o.id));
  res.json({ ok: true });
});

ridersRouter.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id=$1 AND status='pending' AND expires_at > now() ORDER BY created_at`,
    [ownId(req)],
  );
  res.json({ offers: rows });
});

ridersRouter.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  const riderId = ownId(req);
  const offerId = String(req.params.offerId);

  const order = await tx(async (c) => {
    const found = (await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId])).rows[0];
    if (!found) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');

    // Lock the order first, then the rider (same order as the worker, so no deadlock).
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id])).rows[0];
    const rider = (await c.query('SELECT capacity, active_orders FROM users WHERE id=$1 FOR UPDATE', [riderId])).rows[0];
    const offer = (await c.query('SELECT status, expires_at > clock_timestamp() AS live FROM offers WHERE id=$1', [offerId])).rows[0];

    if (offer.status === 'accepted' && o.rider_id === riderId) return o; // repeated accept is harmless
    if (offer.status !== 'pending' || !offer.live) throw new AppError(409, 'OFFER_EXPIRED', 'This offer is no longer open');
    if (o.rider_id || o.status !== 'READY') throw new AppError(409, 'ORDER_UNAVAILABLE', 'Order cannot be taken');
    if (rider.active_orders >= rider.capacity) throw new AppError(409, 'CAPACITY_FULL', 'You are at full capacity');

    await c.query(`UPDATE offers SET status='accepted' WHERE id=$1`, [offerId]);
    await c.query('UPDATE users SET active_orders = active_orders + 1 WHERE id=$1', [riderId]);
    return (await c.query('UPDATE orders SET rider_id=$2, updated_at=now() WHERE id=$1 RETURNING *', [o.id, riderId])).rows[0];
  });
  notifyOrder(order.id);
  res.json(toJson(order));
});
