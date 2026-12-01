import http from 'k6/http';
import { Counter } from 'k6/metrics';

const created = new Counter('orders_created');
const soldOut = new Counter('sold_out');
const unexpected = new Counter('unexpected_responses');
const buyers = 500;
const units = 20;
const base = __ENV.BASE_URL;

export const options = {
  vus: 1,
  iterations: 1,
  batch: buyers,
  batchPerHost: buyers,
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    orders_created: [`count==${units}`],
    sold_out: [`count==${buyers - units}`],
    unexpected_responses: ['count==0'],
    http_reqs: [`count==${buyers}`],
  },
};

export default function () {
  const carts = JSON.parse(__ENV.FLASH_CARTS);
  const requests = carts.map(({ cartId, customer, key }) => ({
    method: 'POST',
    url: `${base}/checkout`,
    body: JSON.stringify({ cartId }),
    params: {
      headers: {
        'Content-Type': 'application/json',
        'X-Customer-Id': customer,
        'Idempotency-Key': key,
      },
      responseCallback: http.expectedStatuses(201, 409),
      timeout: '60s',
    },
  }));
  const ids = new Set();
  unexpected.add(0);
  created.add(0);
  soldOut.add(0);
  http.batch(requests).forEach((response, index) => {
    let body;
    try { body = response.json(); } catch {   }
    if (response.status === 201 && body?.id && body.cartId === carts[index].cartId &&
        body.status === 'pending' && body.reservationState === 'active' && !ids.has(body.id)) {
      ids.add(body.id);
      created.add(1);
    } else if (response.status === 409 && body?.error?.code === 'OUT_OF_STOCK') {
      soldOut.add(1);
    } else {
      unexpected.add(1);
      console.error(`Checkout ${index}: HTTP ${response.status}, ${body?.error?.code ?? response.error ?? 'unexpected response'}`);
    }
  });
}
