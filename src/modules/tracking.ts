import { Router } from 'express';
import { pool } from '../db';
import { auth, currentUser } from '../lib/auth';
import { bus } from '../lib/events';
import { distanceKm, minutesFor } from '../lib/geo';
import { findOrderFor } from './orders';

export const trackingRouter = Router();

export async function snapshot(orderId: string) {
  const o = (await pool.query(
    `SELECT o.status, o.rider_id, o.drop_lat, o.drop_lng, r.lat AS r_lat, r.lng AS r_lng,
            l.lat, l.lng, l.updated_at AS seen_at,
            l.updated_at > now() - interval '60 seconds' AS online
     FROM orders o JOIN users r ON r.id = o.restaurant_id
     LEFT JOIN rider_locations l ON l.rider_id = o.rider_id WHERE o.id=$1`, [orderId])).rows[0];

  const rider = o.lat == null ? null : { lat: o.lat, lng: o.lng, online: o.online, seen_at: o.seen_at };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const shop = { lat: o.r_lat ?? o.drop_lat, lng: o.r_lng ?? o.drop_lng };

  let eta: number | null = null;
  if (o.status === 'DELIVERED') eta = 0;
  else if (o.status === 'PICKED_UP' && rider) eta = minutesFor(distanceKm(rider, drop));
  else if (o.status !== 'CANCELLED') {
    // food preparation + rider to restaurant + restaurant to customer
    const prep = o.status === 'READY' ? 0 : 15;
    const toShop = rider ? minutesFor(distanceKm(rider, shop)) : 5;
    eta = prep + toShop + minutesFor(distanceKm(shop, drop));
  }
  return { order_id: orderId, status: o.status, rider, eta_minutes: eta === null ? null : Math.ceil(eta) };
}

// Server-Sent Events: the connection stays open and we push every change.
trackingRouter.get('/api/orders/:id/track', auth(), async (req, res) => {
  const id = String(req.params.id);
  await findOrderFor(id, currentUser(req));

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = async () => {
    try {
      const data = await snapshot(id);
      res.write(`event: update\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      console.error('Tracking update failed', (e as Error).message);
    }
  };
  bus.on(id, send);
  const beat = setInterval(send, 10_000); // keeps the line open and refreshes the ETA
  req.on('close', () => { clearInterval(beat); bus.off(id, send); });
  await send();
});
