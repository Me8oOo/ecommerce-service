import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { sign } from '../src/domain.js';
const base=(process.env.BASE_URL??'http://localhost:3000').replace(/\/$/,'');
const secret=process.env.PAYMENT_WEBHOOK_SECRET??'local-payment-secret';
const admin=process.env.ADMIN_TOKEN??'local-admin-token';
const customer=`demo-${randomUUID()}`, key=randomUUID();
async function request(method,path,body,headers={}) {
  const r=await fetch(base+path,{method,headers:{'X-Customer-Id':customer,...(body?{'Content-Type':'application/json'}:{}),...headers},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
  const json=await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(json)}`);
  return json;
}
const catalog=await request('GET','/products?q=cotton&inStock=true');
if (!catalog.data.length) throw new Error('No seeded in-stock cotton product. Run npm run seed or use a fresh local database.');
const variantId=catalog.data[0].variants[0].id;
const cart=await request('POST','/carts',{email:'reviewer@example.test',items:[{variantId,quantity:1}]});
const order=await request('POST','/checkout',{cartId:cart.id},{'Idempotency-Key':key});
const replay=await request('POST','/checkout',{cartId:cart.id},{'Idempotency-Key':key});
assert.deepEqual(order,replay);
console.log('Reserved and replayed:',JSON.stringify(order,null,2));
const event={id:randomUUID(),type:'payment.succeeded',orderId:order.id,paymentReference:order.paymentReference,amountCents:order.totalCents,currency:order.currency};
const signed={'X-Payment-Signature':`sha256=${sign(JSON.stringify(event),secret)}`};
console.log('Payment:',await request('POST','/webhooks/payment',event,signed));
console.log('Duplicate payment:',await request('POST','/webhooks/payment',event,signed));
for(const status of ['shipped','delivered']) await request('POST',`/orders/${order.id}/transitions`,{status},{Authorization:`Bearer ${admin}`});
const final=await request('GET',`/orders/${order.id}`);
console.log('Final order:',JSON.stringify(final,null,2));
const today=final.paidAt.slice(0,10);
console.log('Report:',JSON.stringify(await request('GET',`/reports/sales?from=${today}&to=${today}`,undefined,{Authorization:`Bearer ${admin}`}),null,2));
console.log('Confirmation email: open http://localhost:8025 (Mailpit); the outbox is processed asynchronously.');
