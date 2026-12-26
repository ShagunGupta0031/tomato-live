import { PoolClient } from 'pg';
import { pool, tx } from '../db';
import { config } from '../config';
import { bus } from '../lib/events';

// Offer one READY order to the nearest free rider.
async function dispatch(c: PoolClient, orderId: string) {
  const o = (await c.query(
    `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng FROM orders o
     JOIN users r ON r.id = o.restaurant_id WHERE o.id=$1 FOR UPDATE OF o`, [orderId])).rows[0];
  if (!o || o.status !== 'READY' || o.rider_id) return;

  await c.query(`UPDATE offers SET status='expired' WHERE order_id=$1 AND status='pending' AND expires_at <= now()`, [orderId]);
  const open = await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='pending'`, [orderId]);
  if (open.rowCount) return; // its own timeout job is already queued

  const lat = o.r_lat ?? o.drop_lat;
  const lng = o.r_lng ?? o.drop_lng;
  const dLat = config.radiusKm / 111;
  const dLng = dLat / Math.max(Math.cos((lat * Math.PI) / 180), 0.1);

  // The box uses the index; the formula then gives the real distance.
  // Riders silent for 60s are offline. A rider who just missed this order is skipped for 5 minutes.
  const rider = (await c.query(
    `SELECT u.id FROM rider_locations l
     JOIN users u ON u.id = l.rider_id
     CROSS JOIN LATERAL (SELECT 12742 * asin(sqrt(
       power(sin(radians(l.lat - $1) / 2), 2) +
       cos(radians($1)) * cos(radians(l.lat)) * power(sin(radians(l.lng - $2) / 2), 2))) AS km) d
     WHERE l.updated_at > now() - interval '60 seconds'
       AND l.lat BETWEEN $1 - $3 AND $1 + $3 AND l.lng BETWEEN $2 - $4 AND $2 + $4
       AND d.km <= $5
       AND u.active_orders + (SELECT count(*) FROM offers p WHERE p.rider_id = u.id
             AND p.status='pending' AND p.expires_at > now()) < u.capacity
       AND NOT EXISTS (SELECT 1 FROM offers x WHERE x.order_id = $6 AND x.rider_id = u.id
             AND x.created_at > now() - interval '5 minutes')
     ORDER BY d.km LIMIT 1
     FOR UPDATE OF u SKIP LOCKED`,
    [lat, lng, dLat, dLng, config.radiusKm, orderId])).rows[0];

  if (rider) {
    await c.query(`INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1,$2, now() + make_interval(secs => $3))`,
      [orderId, rider.id, config.offerSeconds]);
  }
  // Check again when the offer times out, or soon if no rider was free.
  await c.query(`INSERT INTO jobs (order_id, run_at) VALUES ($1, now() + make_interval(secs => $2))`,
    [orderId, rider ? config.offerSeconds : 3]);
}

// Takes one due job. SKIP LOCKED lets several loops work without taking the same job.
export function runOneJob() {
  return tx(async (c) => {
    const job = (await c.query(
      `DELETE FROM jobs WHERE id = (SELECT id FROM jobs WHERE run_at <= now()
       ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING order_id`)).rows[0];
    if (!job) return false;
    await dispatch(c, job.order_id);
    return true;
  });
}

// With an empty queue, sleep until a new job arrives, so a free database can rest.
async function idle(isStopped: () => boolean) {
  let wake = () => {};
  const woken = new Promise<void>((resolve) => { wake = resolve; });
  bus.once('job', wake); // listen before looking, so no job is missed
  let timer: NodeJS.Timeout | undefined;
  try {
    const queued = (await pool.query('SELECT 1 FROM jobs LIMIT 1').catch(() => ({ rowCount: 1 }))).rowCount;
    if (isStopped()) return;
    const ms = queued ? 500 : 60 * 60 * 1000;
    await Promise.race([woken, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
  } finally {
    clearTimeout(timer);
    bus.off('job', wake);
  }
}

export function startWorker(loops = 3) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try {
        if (await runOneJob()) continue;
      } catch (e) {
        console.error('Dispatch failed, job will be retried', (e as Error).message);
      }
      await idle(() => stopped);
    }
  };
  const running = Array.from({ length: loops }, loop);
  return async () => { stopped = true; bus.emit('job'); await Promise.all(running); };
}
