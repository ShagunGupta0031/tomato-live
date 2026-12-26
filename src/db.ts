import { Pool, PoolClient } from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config';

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
pool.on('error', (e) => console.error('Database connection error', e.message));

// Runs fn inside one transaction: everything succeeds, or nothing does.
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE,
  password_hash text,
  lat double precision,
  lng double precision,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_orders int NOT NULL DEFAULT 0,
  CHECK (active_orders >= 0 AND active_orders <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'PLACED',
  paid boolean NOT NULL DEFAULT false,
  total numeric(10,2) NOT NULL,
  items jsonb NOT NULL,
  drop_lat double precision NOT NULL,
  drop_lng double precision NOT NULL,
  idem_key text NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_rider ON orders (rider_id, status);
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers (order_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id, status);
-- Latest position only. UNLOGGED = cheaper writes; riders resend within 5 seconds anyway.
CREATE UNLOGGED TABLE IF NOT EXISTS rider_locations (
  rider_id uuid PRIMARY KEY,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_locations_pos ON rider_locations (lat, lng);
CREATE TABLE IF NOT EXISTS jobs (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_run_at ON jobs (run_at);
CREATE TABLE IF NOT EXISTS payment_events (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate() {
  await pool.query(schema);
  if (config.adminEmail && config.adminPassword) {
    await pool.query(
      `INSERT INTO users (role, email, password_hash) VALUES ('admin', $1, $2)
       ON CONFLICT (email) DO NOTHING`,
      [config.adminEmail.toLowerCase(), await bcrypt.hash(config.adminPassword, 10)],
    );
  }
}
