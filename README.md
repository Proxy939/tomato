# Tomato Delivery Backend

An interview-friendly delivery platform: Express + Postgres + a small React landing page. The HTTP server and dispatch worker run as one deployable service. The database is the source of truth and the dispatch queue, so multiple API requests or worker instances cannot assign the same order twice.

## Run locally

1. Create a Postgres database (Neon works well) and copy `.env.example` to `.env`.
2. Set `DATABASE_URL` and a production `JWT_SECRET`.
3. Run `npm install`, then `npm run dev`.
4. Open `http://localhost:3000` or `http://localhost:3000/docs`.

The server creates its tables on startup. For a production deploy, set `NODE_ENV=production`, `DATABASE_URL`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, and `ENABLE_EVAL_ACTORS=true` for the evaluator. Build the optional UI with `npm run build`; the same server serves `client/dist`.

For a single-container deploy, use `docker build -t tomato .` followed by `docker run --env-file .env -p 3000:3000 tomato`.

## API flow

Register or use `POST /api/eval/actors` when the eval flag is enabled. Create an order with a unique `Idempotency-Key`. A payment provider calls the signed `POST /api/payments/webhook`; the restaurant can then move `PLACED → ACCEPTED → READY`. `READY` is placed on the database-backed dispatch queue. The worker offers the order to the nearest online rider, the offer expires after 30 seconds, and the rider accepts it with `POST /api/riders/:id/offers/:offerId/accept`. The rider then uses `PICKED_UP → DELIVERED` and sends location pings every five seconds. Customers subscribe to `GET /api/orders/:id/track` as an SSE stream.

All errors have the same shape:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot move order from READY to DELIVERED" } }
```

## Design notes

- Auth is JWT with `customer`, `restaurant`, `rider`, and `admin` roles.
- Order creation is idempotent per customer and `Idempotency-Key`.
- Postgres row locks protect the order and rider during offer acceptance. A unique assignment per order and capacity re-check prevent double assignment and over-capacity riders.
- Latest rider coordinates live on `riders` for fast nearest-rider queries; `rider_location_history` keeps the audit trail. A rider is eligible only when the last ping is within 60 seconds.
- The support endpoint uses internal `getOrderTool` and `classifyDelayReason` functions, so answers only contain the persisted order status and a deterministic reason.
- Payment signatures are HMAC-SHA256 over `<timestamp>.<raw body>` and are time-limited. Event IDs are unique, making retries idempotent.

See `/docs` for the OpenAPI contract. The public repository requirement must be completed by creating a public GitHub repository and pushing this project after the brief unlocks; this workspace does not have permission to create external repositories.
