# E-commerce Order and Inventory Service

This is a small store backend built with Node.js and PostgreSQL. The main thing to try is checkout. If 500 people try to buy the last 20 T-shirts, only 20 should get an order.

## Get it running

Start Docker Desktop, then run these commands from the project folder. If you use Docker Engine, make sure the Compose plugin is installed.

```bash
docker compose up -d --build --wait
docker compose run --rm --no-deps api npm run seed
curl --fail http://127.0.0.1:3000/health
curl --fail 'http://127.0.0.1:3000/products?limit=10'
```

Docker runs the migration on startup. The seed command adds a T-shirt, sneakers, and two promo codes. If the health check returns `{"ok":true}`, the API can reach the database.

## Buy a T-shirt in Postman

Import the [Postman collection](postman/Ecommerce.postman_collection.json) and run these requests in order.

1. Send **Create cart** to add a T-shirt.
2. Send **Checkout** to hold it for 15 minutes. Send **Checkout** again to see the same order come back.
3. Send **Simulate payment succeeded** to pay for the order. Postman signs the request using the local test secret.
4. Send **Mark order shipped**, then **Mark order delivered**.
5. Send **Read order** to see its history and **Sales on payment date** to see the report.

The collection starts with `SAVE10` (10% off). To try `LESS5` (AED 5 off), change the `promoCode` variable and create a new cart. You can see the order confirmation in [Mailpit](http://127.0.0.1:8025).

Prefer the terminal? This runs the demo from checkout through delivery.

```bash
docker compose run --rm --no-deps -e BASE_URL=http://api:3000 api npm run demo
```

If you open pgAdmin, use host `127.0.0.1`, port `5432`, and `store` for the database, username, and password. Right-click **Schemas → public → Tables → promos** and choose **View/Edit Data → All Rows**.

## Check the behavior

```bash
docker compose --profile test up -d --wait test-db
docker compose --profile test run --rm --no-deps -e TEST_DATABASE_URL=postgres://store:store@test-db:5432/store_test api npm test
```

The tests use a separate PostgreSQL database. They check things like two buyers competing for the same stock, a payment arriving after a stock hold expires, and a failed email getting retried.

## Try 500 checkouts at once

```bash
docker compose run --rm --no-deps -e BASE_URL=http://api:3000 api npm run load
```

Each run creates a fresh SKU with 20 units. Look for **20 orders, 480 sold-out responses, zero unexpected responses, and 20 units reserved**.

For the k6 version, install Node.js 22+ and k6, leave Docker running, and run these commands on your machine.

```bash
npm install
BASE_URL=http://127.0.0.1:3000 DATABASE_URL=postgres://store:store@127.0.0.1:5432/store npm run load -- --k6
```

All 23 tests and the flash sale passed with local PostgreSQL 17. The Docker setup still needs an end-to-end run.

## Start here in the code

- Read `checkout()` to see how an order reserves stock and how a retry gets the same response. [orders.js](src/orders.js)
- Follow `paymentWebhook()` to see how a payment consumes the reservation and queues the confirmation email. [payments.js](src/payments.js)
- Look at the catalog and sales queries together. One searches products, the other adds up daily totals that were saved at payment time. [catalog.js](src/catalog.js)
- Open the migration to see the rules PostgreSQL enforces, including the check that reserved stock cannot exceed stock on hand. [001_initial.sql](migrations/001_initial.sql)

Run `docker compose --profile test down` to stop the services and keep the store data.
