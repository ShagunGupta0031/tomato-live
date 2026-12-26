import { Router, Request } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { tx } from '../db';
import { config } from '../config';
import { AppError } from '../lib/errors';
import { notifyOrder } from '../lib/events';

export const paymentsRouter = Router();

export function verifySignature(header: string | undefined, raw: Buffer, secret: string, nowSeconds = Date.now() / 1000) {
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(header ?? '');
  if (!match) return false;
  const [, t, given] = match;
  if (Math.abs(nowSeconds - Number(t)) > 300) return false; // old requests cannot be replayed
  const expected = createHmac('sha256', secret).update(`${t}.`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(given, 'hex'));
}

const body = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.number() }),
});

paymentsRouter.post('/api/payments/webhook', async (req, res) => {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
  if (!verifySignature(req.header('X-Signature'), raw, config.webhookSecret)) {
    throw new AppError(401, 'BAD_SIGNATURE', 'Signature is missing, wrong or too old');
  }
  const event = body.parse(req.body);
  if (event.type !== 'payment.succeeded') {
    res.json({ received: true, ignored: true });
    return;
  }
  const { order_id, amount } = event.data;
  const duplicate = await tx(async (c) => {
    // The primary key on event_id means each event is processed only once.
    const fresh = await c.query('INSERT INTO payment_events (event_id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [event.id, order_id]);
    if (!fresh.rowCount) return true;
    const o = (await c.query('SELECT total FROM orders WHERE id=$1 FOR UPDATE', [order_id])).rows[0];
    if (!o) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (Math.abs(Number(o.total) - amount) > 0.001) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    await c.query('UPDATE orders SET paid=true, updated_at=now() WHERE id=$1', [order_id]);
    return false;
  });
  if (!duplicate) notifyOrder(order_id);
  res.json({ received: true, duplicate });
});
