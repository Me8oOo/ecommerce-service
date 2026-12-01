
(
  set -e
  cd "/Users/jacko/Downloads/ecommerce-service"
  export PATH="/usr/local/bin:/opt/homebrew/opt/postgresql@17/bin:$PATH"
  store_dir=$(mktemp -d /private/tmp/ecommerce-local.XXXXXX)
  initdb -D "$store_dir/db" -U store --auth=trust
  pg_ctl -D "$store_dir/db" -l "$store_dir/postgres.log" -o "-h 127.0.0.1 -p 45432 -k $store_dir" start
  trap 'pg_ctl -D "$store_dir/db" -m fast stop' EXIT
  createdb -h 127.0.0.1 -p 45432 -U store ecommerce_local
  export DATABASE_URL=postgres://store@127.0.0.1:45432/ecommerce_local
  export PORT=3000 ADMIN_TOKEN=local-admin-token PAYMENT_WEBHOOK_SECRET=local-payment-secret
  npm run migrate
  npm run seed
  npm start
)


curl --fail http://127.0.0.1:3000/health
curl --fail 'http://127.0.0.1:3000/products?limit=10'
