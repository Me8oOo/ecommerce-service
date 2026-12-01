# E-commerce service design

## Architecture

The service is a modular Node.js monolith backed by PostgreSQL 17. The HTTP API, reservation expiry worker, and email outbox worker run in one process. Durable state lives in PostgreSQL, so API replicas and workers can share the same database. Direct SQL keeps transaction boundaries, lock ordering, and indexes visible. It also lets checkout and payment update related records atomically using one database connection. [HTTP server](src/http.js) · [Worker lifecycle](src/server.js) · [Transaction helper](src/db.js)

## Checkout and inventory

Available inventory is `stock_on_hand - reserved`. PostgreSQL enforces `0 <= reserved <= stock_on_hand`. Checkout reserves units, payment decrements both counters, and unpaid cancellation or expiry decrements only `reserved`. Checkout commits the reservation, promo claim, order, item snapshots, and initial history entry together. Order items keep the purchase-time price and product details. [Checkout](src/orders.js) · [Schema](migrations/001_initial.sql)

Checkout runs at `READ COMMITTED` and takes row locks in this order:

1. Claim the idempotency record for the customer and key.
2. Lock the cart and check that it has no order.
3. Lock the variants in ascending UUID order, then check available stock.
4. Lock the promo row, if supplied, and claim a use only while it is valid and under its cap.

Two carts listing the same variants in reverse order still acquire those locks in the same order. Competing requests for a single variant serialize at its row lock. The reservation `UPDATE` also checks availability in its `WHERE` clause. Unpaid cancellation and expiry return claimed promo uses. [Stock and promo locks](src/orders.js) · [Cart locks](src/carts.js)

The unique `(customer_id, key)` constraint makes simultaneous retries wait for the original transaction. The stored request hash detects reuse with a different cart or promo. A savepoint allows a business failure such as `OUT_OF_STOCK` to roll back any checkout changes while preserving the error response for replay. Unexpected errors roll back the whole transaction. The unique order constraint on `cart_id` also prevents two orders for the same cart under different keys. [Idempotency and savepoint](src/orders.js) · [Constraints](migrations/001_initial.sql)

## Reservations and payment processing

A pending order holds stock for 15 minutes using the database clock. The expiry worker finds pending orders through a partial index on `(expires_at, id)` and uses `FOR NO KEY UPDATE SKIP LOCKED` to process one order per transaction. Payment, cancellation, and expiry lock the order row before settling its reservation. The payment handler checks the deadline **after** taking that lock, so delayed expiry polling cannot turn a late payment into a fulfilled order. Expired holds can temporarily reduce availability until a worker releases them. [Expiry and state changes](src/orders.js) · [Payment processing](src/payments.js)

The normal lifecycle is `pending → paid → shipped → delivered`. Pending orders can be cancelled. Paid, shipped, and delivered orders can be refunded. Each valid transition records its old status, new status, reason, and actor in the same transaction. The webhook verifies HMAC-SHA256 over the raw request bytes and checks the payment reference, amount, and currency. A unique provider event ID prevents reprocessing a duplicate. An older failure leaves a paid order intact, and a refund received before payment cancels the hold. A late capture creates a `payment_issues` record for reconciliation. [State rules](src/domain.js) · [Webhook signature](src/http.js) · [Payment events](src/payments.js)

## Confirmation delivery

The payment transaction inserts one `order.confirmation` outbox row per order. A worker claims a job with `SKIP LOCKED` and a 60-second lease, then sends SMTP outside the transaction. The acknowledgment is conditional on the lease token, so an earlier worker cannot overwrite a newer worker's result. Failures retry after 10, 20, 40 seconds and so on. After eight attempts, the job is marked as failed. A crash after SMTP accepts the message but before the worker records success can produce a duplicate email. [Outbox worker](src/outbox.js)

## Catalog and reporting

- **Catalog.** A stored `tsvector` and a GIN index support English full-text search. Category and variant indexes support filtering, and price and stock conditions apply to the same variant. Pagination continues after the last product UUID, and the cursor carries a fingerprint of the original filters. Separate pages can reflect inventory changes between requests. [Catalog query](src/catalog.js) · [Indexes](migrations/001_initial.sql)
- **Sales.** Payment and refund transactions update totals by UTC day and by product. A stable shard derived from the order UUID spreads writes across 32 counters per grouping. Refunds subtract on the UTC date they are processed. The report reads both totals and the top ten products in a single read-only `REPEATABLE READ` transaction. This adds work to payment writes and keeps reports from scanning raw orders. Report cost still grows with the requested date range and the number of product totals. [Sales updates](src/payments.js) · [Report query](src/catalog.js)

## Known limits and 100× traffic

The demo uses a customer ID header, a shared staff token, and one currency (AED). A production deployment needs authenticated customer and staff identities, a real payment provider integration, and operational alerts for late captures and failed email jobs. Checkout retries and provider event records also need a retention policy that respects their retry windows.

| Area | Next step at higher traffic |
|---|---|
| API and database | Track p95/p99 latency, pool wait, and database CPU. Add API replicas with a shared database connection budget. |
| Flash-sale SKU | Measure row-lock wait and conflicts. Limit in-flight requests per SKU to keep a single hot variant from saturating the connection pool. Keep PostgreSQL as the authority for reservation decisions. |
| Background workers | Run workers separately from HTTP traffic and size them by reservation expiry lag, oldest unsent email, and failed-job counts. |
| Sales reports | Benchmark representative date ranges and product counts. Consider partitioning rollups or serving reports from a replica if read load warrants it. A replica introduces report lag. |

## Verification

The local PostgreSQL 17 run passed all **23 unit and integration tests**. With **500 concurrent checkout attempts for 20 units**, k6 observed **20 orders, 480 sold-out responses, and zero unexpected responses**. PostgreSQL confirmed **20 persisted pending orders, 20 reserved units, and zero available units**. The Docker setup and report latency at production volume still need end-to-end verification. [Run the checks](README.md)
