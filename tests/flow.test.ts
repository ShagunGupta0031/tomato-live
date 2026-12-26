// Integration tests. They need DATABASE_URL pointing to an EMPTY test database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'crypto';
import { app } from '../src/app';
import { migrate, pool } from '../src/db';
import { startWorker } from '../src/worker/dispatch';
import { config } from '../src/config';

let base = '';
let server: ReturnType<typeof app.listen>;
let stop: () => Promise<void>;

before(async () => {
  config.evalMode = true;
  await migrate();
  await pool.query('TRUNCATE jobs, offers, orders, rider_locations, payment_events, users CASCADE');
  stop = startWorker();
  server = app.listen(0);
  base = `http://localhost:${(server.address() as any).port}`;
});
after(async () => { await stop(); server.closeAllConnections(); server.close(); await pool.end(); });

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}

function pay(orderId: string, amount: number, id = randomUUID(), secret = config.webhookSecret) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return call('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${v1}` });
}

const near = { lat: 28.61, lng: 77.2 };
let actors: any;

const newOrder = (key: string) => call('POST', '/api/orders', actors.customers[0].token,
  { restaurant_id: actors.restaurants[0].id }, { 'Idempotency-Key': key });
const move = (id: string, status: string, token = actors.restaurants[0].token) =>
  call('POST', `/api/orders/${id}/status`, token, { status });

test('order, payment and state rules', async () => {
  actors = (await call('POST', '/api/eval/actors', undefined, { riders: 5, restaurants: 1, customers: 1, near, rider_capacity: 2 })).body;
  const [a, b] = await Promise.all([newOrder('same'), newOrder('same')]);
  assert.equal(a.body.id, b.body.id, 'no duplicate order');
  const id = a.body.id;
  assert.equal((await move(id, 'ACCEPTED')).body.error.code, 'PAYMENT_PENDING');
  assert.equal((await move(id, 'DELIVERED')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await pay(id, 100, 'evt_x', 'wrong')).status, 401);
  assert.equal((await pay(id, 100, 'evt_1')).body.duplicate, false);
  assert.equal((await pay(id, 100, 'evt_1')).body.duplicate, true);
  assert.equal((await move(id, 'ACCEPTED')).status, 200);
  assert.equal((await move(id, 'CANCELLED', actors.customers[0].token)).status, 403);
  const ask = await call('POST', '/api/support/ask', actors.customers[0].token, { question: 'where is my order?' });
  assert.match(ask.body.answer, /ACCEPTED/);
  await move(id, 'CANCELLED');
});

test('dispatch race: one rider per order, never above capacity', async () => {
  for (const r of actors.riders) await call('POST', `/api/riders/${r.id}/location`, r.token, near);
  const ids: string[] = [];
  for (let i = 0; i < 15; i++) {
    const o = (await newOrder(`race-${i}`)).body;
    await pay(o.id, o.total);
    await move(o.id, 'ACCEPTED');
    await move(o.id, 'READY');
    ids.push(o.id);
  }
  // Every rider accepts everything offered, all at once, each twice.
  for (let round = 0; round < 8; round++) {
    await new Promise((r) => setTimeout(r, 700));
    await Promise.all(actors.riders.map(async (r: any) => {
      const { offers } = (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body;
      await Promise.all(offers.flatMap((o: any) => [1, 2].map(() =>
        call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token))));
    }));
  }
  const load = (await pool.query(`SELECT rider_id, count(*)::int AS n FROM orders WHERE rider_id IS NOT NULL AND status='READY' GROUP BY rider_id`)).rows;
  assert.ok(load.every((x) => x.n <= 2));
  assert.equal(load.reduce((s, x) => s + x.n, 0), 10, '5 riders x capacity 2');
  const accepted = (await pool.query(`SELECT order_id FROM offers WHERE status='accepted'`)).rows;
  assert.equal(new Set(accepted.map((x) => x.order_id)).size, accepted.length);
});

test('late accept is rejected', async () => {
  await pool.query(`UPDATE orders SET status='CANCELLED' WHERE status='READY'`);
  await pool.query('UPDATE users SET active_orders=0');
  await pool.query(`UPDATE offers SET status='cancelled' WHERE status='pending'`);
  const o = (await newOrder('late')).body;
  await pay(o.id, o.total);
  await move(o.id, 'ACCEPTED');
  await move(o.id, 'READY');
  await new Promise((r) => setTimeout(r, 1500));
  const offer = (await pool.query(`SELECT id, rider_id FROM offers WHERE order_id=$1`, [o.id])).rows[0];
  await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id=$1`, [offer.id]);
  const rider = actors.riders.find((r: any) => r.id === offer.rider_id);
  const res = await call('POST', `/api/riders/${rider.id}/offers/${offer.id}/accept`, rider.token);
  assert.equal(res.body.error.code, 'OFFER_EXPIRED');
});
