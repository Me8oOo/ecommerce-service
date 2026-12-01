import { before,after,beforeEach,test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createPool } from '../src/db.js';
import { createHttpServer } from '../src/http.js';
import { expireOne } from '../src/orders.js';
import { claimOutbox,deliverOne,MAX_ATTEMPTS } from '../src/outbox.js';
import { sign } from '../src/domain.js';
import { migrate } from '../scripts/migrate.js';
import { seed,ids } from '../scripts/seed.js';

let pool,server,base;
const settings={adminToken:'test-admin',webhookSecret:'test-payment-secret'};
const staff={Authorization:`Bearer ${settings.adminToken}`};
const one=(variantId=ids.small,quantity=1)=>[{variantId,quantity}];
const unique=()=>randomUUID();
async function api(method,path,body,headers={}) {
  const response=await fetch(base+path,{method,headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(45000)});
  const raw=await response.text();
  return {status:response.status,body:JSON.parse(raw),raw};
}
async function cart(items=one(),customer=unique()) {
  const r=await api('POST','/carts',{email:'test@example.test',items},{'X-Customer-Id':customer});
  assert.equal(r.status,201,JSON.stringify(r.body));
  return {customer,cartId:r.body.id,key:unique()};
}
const buy=(c,promoCode,key=c.key)=>api('POST','/checkout',{cartId:c.cartId,...(promoCode?{promoCode}:{})},{'X-Customer-Id':c.customer,'Idempotency-Key':key});
const readOrder=(c,id)=>api('GET',`/orders/${id}`,undefined,{'X-Customer-Id':c.customer});
const move=(id,status)=>api('POST',`/orders/${id}/transitions`,{status},staff);
async function pay(order,type='payment.succeeded',id=unique(),overrides={}) {
  const body={id,type,orderId:order.id,paymentReference:order.paymentReference,amountCents:order.totalCents,currency:order.currency,...overrides};
  return api('POST','/webhooks/payment',body,{'X-Payment-Signature':`sha256=${sign(JSON.stringify(body),settings.webhookSecret)}`});
}
async function count(sql,params=[]) { const {rows:[row]}=await pool.query(sql,params); return Number(row.n); }
async function stock(id=ids.small) { const {rows:[row]}=await pool.query('SELECT stock_on_hand,reserved,stock_on_hand-reserved AS available FROM variants WHERE id=$1',[id]); return row; }
async function carts(n,makeItems=()=>one()) {
  const result=[];
  for(let offset=0;offset<n;offset+=20) result.push(...await Promise.all(Array.from({length:Math.min(20,n-offset)},(_,i)=>cart(makeItems(offset+i)))));
  return result;
}
async function expire(id) { await pool.query(`UPDATE orders SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,[id]); }
before(async()=>{
  const url=process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith('_test')) throw new Error('Set TEST_DATABASE_URL to a dedicated database whose name ends with _test. This suite truncates its own tables.');
  pool=createPool(url,20);
  await migrate(pool);
  server=createHttpServer(pool,settings,{logger:(level,event,fields)=>{if(level==='error') console.error(JSON.stringify({event,...fields}));}});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  base=`http://127.0.0.1:${server.address().port}`;
});
after(async()=>{
  if(server?.listening) await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
  if(pool) await pool.end();
});
beforeEach(async()=>{
  await pool.query(`TRUNCATE outbox,payment_issues,payment_events,idempotency_keys,order_history,order_items,orders,cart_items,carts,promos,sales_daily_products,sales_daily,variants,products RESTART IDENTITY`);
  await seed(pool);
});

test('catalog FTS, same-variant filters and cursor pagination',async()=>{
  const found=await api('GET','/products?q=running');
  assert.equal(found.status,200); assert.deepEqual(found.body.data.map(x=>x.id),[ids.shoes]);
  await pool.query('UPDATE variants SET stock_on_hand=0 WHERE id=$1',[ids.medium]);
  const mismatch=await api('GET','/products?category=clothing&minPrice=2000&inStock=true');
  assert.deepEqual(mismatch.body.data,[]);  
  const matching=await api('GET','/products?category=clothing&minPrice=2000&maxPrice=2500&inStock=false');
  assert.equal(matching.body.data[0].variants[0].id,ids.medium);
  const first=await api('GET','/products?limit=1'); assert.ok(first.body.nextCursor);
  const second=await api('GET',`/products?limit=1&cursor=${first.body.nextCursor}`);
  assert.equal(second.body.nextCursor,null); assert.notEqual(first.body.data[0].id,second.body.data[0].id);
  assert.equal((await api('GET',`/products?category=clothing&cursor=${first.body.nextCursor}`)).status,400);
  assert.equal((await api('GET','/products?minPrice=200&maxPrice=100')).status,400);
});

test('cart ownership, validation, mutation and order snapshot',async()=>{
  const c=await cart([]);
  assert.equal((await buy(c)).status,422);
  const path=`/carts/${c.cartId}`;
  assert.equal((await api('GET',path,undefined,{'X-Customer-Id':'another'})).status,404);
  const update=await api('PUT',path+'/items',{items:[...one(ids.small),...one(ids.small)]},{'X-Customer-Id':c.customer});
  assert.deepEqual(update.body.items,one(ids.small,2));
  const r=await buy(c,undefined,unique()); assert.equal(r.status,201);
  assert.equal(r.body.subtotalCents,3998);
  assert.equal((await api('PUT',path+'/items',{items:[]},{'X-Customer-Id':c.customer})).status,409);
  await pool.query('UPDATE variants SET price_cents=1 WHERE id=$1',[ids.small]);
  const original=await readOrder(c,r.body.id); assert.equal(original.body.items[0].unitPriceCents,1999);
});

test('120 competing checkouts reserve exactly 20 units, all other requests sold out',async()=>{
  const buyers=await carts(120);
  const results=await Promise.all(buyers.map(c=>buy(c)));
  assert.equal(results.filter(r=>r.status===201).length,20);
  assert.equal(results.filter(r=>r.status===409&&r.body.error.code==='OUT_OF_STOCK').length,100);
  assert.deepEqual(await stock(),{stock_on_hand:20,reserved:20,available:0});
  assert.equal(await count('SELECT count(*) AS n FROM orders'),20);
  assert.equal(await count('SELECT sum(quantity) AS n FROM order_items'),20);
  assert.equal(await count('SELECT count(*) AS n FROM order_history'),20);
});

test('concurrent same-key retries replay the exact original response even after payment',async()=>{
  const c=await cart();
  const replies=await Promise.all(Array.from({length:30},()=>buy(c)));
  for(const r of replies) { assert.equal(r.status,201); assert.equal(r.raw,replies[0].raw); }
  const order=replies[0].body;
  assert.equal(await count('SELECT count(*) AS n FROM orders'),1);
  assert.equal((await stock()).reserved,1);
  assert.equal((await buy(c,'SAVE10')).body.error.code,'IDEMPOTENCY_KEY_REUSED');
  assert.equal((await buy(c,undefined,unique())).body.error.code,'CART_ALREADY_CHECKED_OUT');
  assert.equal((await pay(order)).body.outcome,'paid');
  assert.equal((await buy(c)).raw,replies[0].raw);
  assert.equal((await readOrder(c,order.id)).body.status,'paid');
  assert.deepEqual(await stock(),{stock_on_hand:19,reserved:0,available:19});
});

test('a failed checkout is replayable and does not leak reservations',async()=>{
  const c=await cart(one(ids.small,21));
  const rejected=await buy(c,'LESS5'); assert.equal(rejected.body.error.code,'OUT_OF_STOCK');
  await pool.query('UPDATE variants SET stock_on_hand=100 WHERE id=$1',[ids.small]);
  assert.equal((await buy(c,'LESS5')).raw,rejected.raw);
  assert.equal(await count("SELECT claimed_uses AS n FROM promos WHERE code='LESS5'"),0);
  assert.equal((await buy(c,'LESS5',unique())).status,201);
});

test('opposite item order completes without deadlocks or partial stock changes',async()=>{
  await pool.query('UPDATE variants SET stock_on_hand=100 WHERE id=ANY($1::uuid[])',[[ids.small,ids.medium]]);
  const items=[...one(ids.small),...one(ids.medium)];
  const buyers=await carts(40,i=>i%2?[...items].reverse():items);
  const results=await Promise.all(buyers.map(c=>buy(c)));
  assert.equal(results.filter(r=>r.status===201).length,40,JSON.stringify(results.filter(r=>r.status!==201)));
  assert.equal((await stock(ids.small)).reserved,40);
  assert.equal((await stock(ids.medium)).reserved,40);
});

test('concurrent promo cap; cancellation returns an unused claim; expired promo rejected',async()=>{
  const buyers=await carts(30,i=>one([ids.small,ids.medium,ids.sneaker][i%3]));
  const results=await Promise.all(buyers.map(c=>buy(c,'LESS5')));
  const success=results.filter(r=>r.status===201);
  assert.equal(success.length,5);
  assert.equal(results.filter(r=>r.status===409&&r.body.error.code==='PROMO_UNAVAILABLE').length,25);
  assert.equal(await count("SELECT claimed_uses AS n FROM promos WHERE code='LESS5'"),5);
  assert.equal((await stock(ids.small)).reserved+(await stock(ids.medium)).reserved+(await stock(ids.sneaker)).reserved,5);
  assert.equal(success[0].body.discountCents,500);
  assert.equal((await move(success[0].body.id,'cancelled')).status,200);
  assert.equal(await count("SELECT claimed_uses AS n FROM promos WHERE code='LESS5'"),4);
  assert.equal((await buy(await cart(one(ids.medium)),'LESS5')).status,201);
  await pool.query("UPDATE promos SET expires_at=clock_timestamp()-interval '1 second' WHERE code='SAVE10'");
  assert.equal((await buy(await cart(one(ids.medium)),'SAVE10')).body.error.code,'PROMO_UNAVAILABLE');
});

test('reservation expiry workers release each hold only once and reclaim promo quota',async()=>{
  const c=await cart(one(ids.small,3)), order=(await buy(c,'LESS5')).body;
  assert.equal((await stock()).reserved,3);
  assert.equal(await expireOne(pool),false);  
  await expire(order.id);
  const workers=await Promise.all(Array.from({length:10},()=>expireOne(pool)));
  assert.equal(workers.filter(Boolean).length,1);
  assert.deepEqual(await stock(),{stock_on_hand:20,reserved:0,available:20});
  assert.equal(await count("SELECT claimed_uses AS n FROM promos WHERE code='LESS5'"),0);
  const r=await readOrder(c,order.id); assert.equal(r.body.status,'cancelled');
  assert.deepEqual(r.body.history.map(h=>h.to),['pending','cancelled']);
  assert.equal((await pay(order)).body.outcome,'refund_required');
  assert.equal(await count('SELECT count(*) AS n FROM payment_issues WHERE resolved_at IS NULL'),1);
  assert.equal((await pay(order,'payment.refunded')).body.outcome,'cancelled_payment_refunded');
  assert.equal(await count('SELECT count(*) AS n FROM payment_issues WHERE resolved_at IS NULL'),0);
  assert.equal(await count('SELECT count(*) AS n FROM outbox'),0);
});

test('late payment is rejected for fulfillment even when expiry worker has not run',async()=>{
  const c=await cart(),order=(await buy(c)).body;
  await expire(order.id);
  assert.equal((await pay(order)).body.outcome,'refund_required');
  assert.equal((await readOrder(c,order.id)).body.status,'cancelled');
  assert.equal((await stock()).reserved,0);
});

test('expiry and success raced together preserve the reservation invariant',async()=>{
  const c=await cart(),order=(await buy(c)).body;
  await expire(order.id);
  const [result]=await Promise.all([pay(order),expireOne(pool),expireOne(pool)]);
  assert.equal(result.body.outcome,'refund_required');
  assert.equal((await readOrder(c,order.id)).body.status,'cancelled');
  assert.deepEqual(await stock(),{stock_on_hand:20,reserved:0,available:20});
  assert.equal(await count('SELECT count(*) AS n FROM order_history'),2);
});

test('signed webhooks are idempotent, out of order safe, and transitions are audited',async()=>{
  const c=await cart(one(ids.small,2)),order=(await buy(c,'SAVE10')).body;
  assert.equal((await move(order.id,'delivered')).body.error.code,'INVALID_TRANSITION');
  assert.equal((await api('POST','/webhooks/payment',{},{})).status,401);
  assert.equal((await pay(order,'payment.succeeded',unique(),{amountCents:1})).status,422);
  assert.equal((await pay(order,'payment.failed')).body.outcome,'failure_recorded');
  const eventId=unique();
  const duplicate=await Promise.all(Array.from({length:20},()=>pay(order,'payment.succeeded',eventId)));
  assert.ok(duplicate.every(r=>r.status===200&&r.body.outcome==='paid'));
  assert.equal((await pay(order)).body.outcome,'already_paid');
  assert.equal((await pay(order,'payment.failed',eventId)).body.error.code,'EVENT_ID_REUSED');
  assert.equal((await pay(order,'payment.failed')).body.outcome,'failure_recorded');
  assert.equal((await readOrder(c,order.id)).body.status,'paid');
  assert.equal((await move(order.id,'cancelled')).status,409);
  assert.equal((await move(order.id,'shipped')).status,200);
  assert.equal((await move(order.id,'delivered')).status,200);
  assert.equal((await pay(order,'payment.refunded')).body.outcome,'refunded');
  assert.equal((await pay(order)).body.outcome,'already_refunded');
  assert.equal((await pay(order,'payment.refunded')).body.outcome,'already_refunded');
  const final=await readOrder(c,order.id);
  assert.equal(final.body.status,'refunded');
  assert.deepEqual(final.body.history.map(h=>h.to),['pending','paid','shipped','delivered','refunded']);
  assert.equal(await count('SELECT count(*) AS n FROM outbox'),1);
  assert.equal(await count("SELECT claimed_uses AS n FROM promos WHERE code='SAVE10'"),1);
  assert.deepEqual(await stock(),{stock_on_hand:18,reserved:0,available:18});
});

test('refund before payment success never resurrects a cancelled order',async()=>{
  const c=await cart(),order=(await buy(c)).body;
  assert.equal((await pay(order,'payment.refunded')).body.outcome,'refunded_before_capture');
  assert.equal((await pay(order)).body.outcome,'already_refunded');
  assert.equal((await readOrder(c,order.id)).body.status,'cancelled');
  assert.deepEqual(await stock(),{stock_on_hand:20,reserved:0,available:20});
  assert.equal(await count('SELECT count(*) AS n FROM payment_issues'),0);
  assert.equal(await count('SELECT count(*) AS n FROM outbox'),0);
});

test('outbox lease protects concurrent consumers; retry backoff and dead letters are durable',async()=>{
  const order=(await buy(await cart())).body;
  await pay(order);
  let calls=0;
  const first=await deliverOne(pool,async()=>{calls++;throw new Error('temporary mail error');});
  assert.equal(first,true);
  assert.equal(await deliverOne(pool,async()=>{calls++;}),false);
  const {rows:[failed]}=await pool.query('SELECT attempts,available_at>clock_timestamp() AS delayed,sent_at FROM outbox');
  assert.deepEqual(failed,{attempts:1,delayed:true,sent_at:null});
  await pool.query("UPDATE outbox SET available_at=clock_timestamp()-interval '1 second'");
  const deliveries=await Promise.all(Array.from({length:8},()=>deliverOne(pool,async job=>{calls++;assert.equal(job.payload.orderId,order.id);})));
  assert.equal(deliveries.filter(Boolean).length,1); assert.equal(calls,2);
  assert.equal(await count('SELECT count(*) AS n FROM outbox WHERE sent_at IS NOT NULL'),1);
  const second=(await buy(await cart())).body; await pay(second);
  await pool.query('UPDATE outbox SET attempts=$1 WHERE order_id=$2',[MAX_ATTEMPTS-1,second.id]);
  await deliverOne(pool,async()=>{throw new Error('permanent failure');});
  assert.equal(await count('SELECT count(*) AS n FROM outbox WHERE dead_at IS NOT NULL'),1);
});

test('expired outbox lease is recoverable with a fresh fencing token',async()=>{
  const order=(await buy(await cart())).body; await pay(order);
  const first=await claimOutbox(pool); assert.ok(first.lease_token);
  assert.equal(await claimOutbox(pool),null);
  await pool.query("UPDATE outbox SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[first.id]);
  const recovered=await claimOutbox(pool);
  assert.equal(recovered.id,first.id); assert.notEqual(recovered.lease_token,first.lease_token); assert.equal(recovered.attempts,2);
});

test('sales reports reconcile captured revenue, discounts, products and refunds',async()=>{
  const order=(await buy(await cart([...one(ids.small),...one(ids.sneaker)]),'SAVE10')).body;
  assert.equal(order.items.reduce((sum,l)=>sum+l.netCents,0),order.totalCents);
  await pay(order);
  const {rows:[day]}=await pool.query("SELECT to_char(paid_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day FROM orders WHERE id=$1",[order.id]);
  const url=`/reports/sales?from=${day.day}&to=${day.day}`;
  assert.equal((await api('GET',url)).status,401);
  const report=await api('GET',url,undefined,staff);
  assert.equal(report.status,200);
  assert.equal(Number(report.body.daily[0].revenueCents),order.totalCents);
  assert.equal(report.body.topProducts.reduce((sum,p)=>sum+Number(p.revenueCents),0),order.totalCents);
  assert.equal(report.body.topProducts[0].productId,ids.shoes);
  await pay(order,'payment.refunded');
  const {rows:[refundDay]}=await pool.query("SELECT to_char(payment_refunded_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day FROM orders WHERE id=$1",[order.id]);
  const net=await api('GET',`/reports/sales?from=${day.day}&to=${refundDay.day}`,undefined,staff);
  assert.equal(net.body.daily.reduce((sum,p)=>sum+Number(p.revenueCents),0),0);
  assert.equal(net.body.topProducts.reduce((sum,p)=>sum+Number(p.revenueCents),0),0);
  const empty=await api('GET','/reports/sales?from=2000-01-01&to=2000-01-03',undefined,staff);
  assert.deepEqual(empty.body.daily.map(x=>x.revenueCents),['0','0','0']);
  assert.equal((await api('GET','/reports/sales?from=2026-02-30&to=2026-03-01',undefined,staff)).status,400);
});
