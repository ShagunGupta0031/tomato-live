# Architecture

One deployable Node.js app with separate modules, plus PostgreSQL.

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|HTTP| API
  API --> DB[(PostgreSQL)]
  API -->|job row when READY| Q[[jobs table = queue]]
  Q --> W[Dispatch worker]
  W --> DB
  R[Rider ping every 5s] --> API
  API -->|SSE| C
  P[Payment provider] -->|signed webhook| API
  API --> AI[AI support: tool calls]
  AI --> DB
```

## Data model
| Table | Holds |
|---|---|
| users | role, login, restaurant position, rider capacity and active_orders |
| orders | status, paid, total, assigned rider, idempotency key |
| offers | order offered to a rider, expiry, status |
| rider_locations | one latest position per rider (UNLOGGED) |
| jobs | dispatch queue with run_at |
| payment_events | processed webhook ids |

## No double assignment
- Accept runs in one transaction that locks the order row, then the rider row (`FOR UPDATE`), then re-checks offer, order and capacity.
- A partial unique index allows only one pending offer per order.
- A CHECK constraint keeps `active_orders <= capacity` even if code has a bug.

## Late accept
The offer is checked against the database clock. After expiry the API returns 409 `OFFER_EXPIRED`, and the worker offers the order to the next rider.

## Location writes
Each ping is one upsert into an UNLOGGED table, so the table stays one row per rider. A rider silent for 60s is ignored by dispatch.
To scale further: move positions to Redis GEO, or batch writes, or partition by city area.

## Trade-offs
- Queue in PostgreSQL (`SKIP LOCKED`) instead of Redis: one less service and jobs commit together with the order. Lower maximum throughput.
- Bounding box + distance formula instead of PostGIS: simpler, good enough for one city.
- Tracking events are kept in memory, so it works with one server. Several servers would need LISTEN/NOTIFY or Redis pub/sub.
- ETA uses straight-line distance at 20 km/h, not real roads.
