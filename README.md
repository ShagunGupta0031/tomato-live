# Tomato Live
Order dispatch and live tracking backend. API docs: `/docs`.

## Setup
Needs Node.js 20+ and PostgreSQL.

    npm install
    cp .env.example .env    # fill in the values
    npm run dev

Tables are created at startup.

## Test logins
- Admin: set by `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
- Others: `POST /api/auth/register`, or `POST /api/eval/actors` when `EVAL_MODE=true`.

## Request examples
- Register: `{"email","password","role":"customer|restaurant|rider","lat","lng"}`
- Create order (header `Idempotency-Key`): `{"restaurant_id","items":[{"name","qty","price"}],"drop":{"lat","lng"}}`
- Status: `{"status":"ACCEPTED"}`
- Location: `{"lat","lng"}`
- Ask: `{"question","order_id"}` (order_id optional)

## Live tracking
`GET /api/orders/:id/track` is Server-Sent Events. Use a Bearer header or `?token=`.

## Assumptions
- The webhook marks an order paid; the restaurant can then move it to ACCEPTED.
- A repeated payment event returns 200 with `duplicate: true` and changes nothing.

## Tests
`npm test` needs `DATABASE_URL` for an **empty test database**. It deletes all data.

`npm run simulate -- <url>` creates 200 orders and 100 moving riders (needs `EVAL_MODE=true`).

## Feature status
- [x] Auth, roles, validation, error format
- [x] Order state machine, idempotent creation
- [x] Payment webhook
- [x] Rider locations, offline after 60s
- [x] Dispatch worker with 30s offers
- [x] Live tracking with ETA
- [x] AI support and delay reasons (model optional)
- [x] Race tests, simulator, rate limiting
- [ ] Order batching, surge-aware assignment

## AI usage log
- 24 Dec: Claude wrote the server skeleton and error handling.
- 26 Dec: Claude wrote the rest of the backend, tests, simulator and documents.
"# tomato-live" 
