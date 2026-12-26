// Creates 100 moving riders and 200 orders. Usage: npm run simulate -- https://your-app-url
import { createHmac, randomUUID } from 'crypto';

const base = process.argv[2] || 'http://localhost:3000';
const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, token?: string, body?: string, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method, body,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  });
  return (await r.json()) as any;
}

async function main() {
  const near = { lat: 28.61, lng: 77.2 };
  const a = await call('POST', '/api/eval/actors', undefined,
    JSON.stringify({ riders: 100, restaurants: 10, customers: 20, near, rider_capacity: 2 }));
  if (a.error) throw new Error(a.error.message);
  let running = true;
  let accepted = 0;

  const riders = a.riders.map(async (r: any) => {
    const pos = { lat: near.lat + (Math.random() - 0.5) / 50, lng: near.lng + (Math.random() - 0.5) / 50 };
    while (running) {
      pos.lat += (Math.random() - 0.5) / 2000;
      pos.lng += (Math.random() - 0.5) / 2000;
      await call('POST', `/api/riders/${r.id}/location`, r.token, JSON.stringify(pos));
      const { offers = [] } = await call('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const o of offers) {
        const res = await call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        if (res.error) continue;
        accepted++;
        // Deliver a little later to free capacity.
        sleep(10_000).then(async () => {
          for (const status of ['PICKED_UP', 'DELIVERED']) {
            await call('POST', `/api/orders/${o.order_id}/status`, r.token, JSON.stringify({ status }));
          }
        });
      }
      await sleep(5000);
    }
  });

  await sleep(3000);
  for (let i = 0; i < 200; i++) {
    const c = a.customers[i % a.customers.length];
    const shop = a.restaurants[i % a.restaurants.length];
    const order = await call('POST', '/api/orders', c.token, JSON.stringify({ restaurant_id: shop.id }), { 'Idempotency-Key': randomUUID() });
    const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    await call('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${v1}` });
    for (const status of ['ACCEPTED', 'READY']) {
      await call('POST', `/api/orders/${order.id}/status`, shop.token, JSON.stringify({ status }));
    }
    if (i % 20 === 0) console.log(`orders: ${i}, accepted by riders: ${accepted}`);
  }
  await sleep(40_000);
  running = false;
  await Promise.all(riders);
  console.log(`Done. 200 orders, ${accepted} assigned.`);
}
main();
