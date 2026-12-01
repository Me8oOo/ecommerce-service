import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { CURRENCY, fail, hash, integer, text, uuid } from './domain.js';
import { cancel, getLockedOrder, orderLines, settleStock, transition } from './orders.js';

export async function paymentWebhook(pool,body) {
  const e = parseEvent(body), digest = hash(JSON.stringify(e));
  return tx(pool, async c => {
    const order = await getLockedOrder(c,e.orderId);
    if (order.payment_reference !== e.paymentReference || Number(order.total_cents) !== e.amountCents || order.currency !== e.currency) fail(422,'PAYMENT_MISMATCH');
    const inserted = await c.query(`INSERT INTO payment_events(event_id,order_id,payload_hash,event_type) VALUES($1,$2,$3,$4)
      ON CONFLICT (event_id) DO NOTHING`, [e.id,e.orderId,digest,e.type]);
    if (!inserted.rowCount) {
      const { rows:[previous] } = await c.query('SELECT payload_hash,outcome FROM payment_events WHERE event_id=$1',[e.id]);
      if (previous.payload_hash !== digest) fail(409,'EVENT_ID_REUSED');
      return { received:true,outcome:previous.outcome };
    }
    let outcome;
    if (e.type === 'payment.failed') {
      outcome = 'failure_recorded';
    } else if (e.type === 'payment.succeeded') {
      if (order.payment_refunded_at) outcome = 'already_refunded';
      else if (order.status === 'pending') {
        const { rows:[clock] } = await c.query('SELECT clock_timestamp() >= $1::timestamptz AS expired',[order.expires_at]);
        if (clock.expired) {
          await cancel(c,order,'payment arrived after reservation deadline','payment_webhook');
          outcome = 'refund_required';
        } else {
          const lines = await settleStock(c,order,true);
          const paid = await transition(c,order,'paid','payment succeeded','payment_webhook');
          await addSales(c,paid,lines,paid.paid_at,1);
          await confirmation(c,paid);
          outcome = 'paid';
        }
      } else if (order.status === 'cancelled') outcome = 'refund_required';
      else outcome = 'already_paid';
      if (outcome === 'refund_required') {
        await c.query(`INSERT INTO payment_issues(order_id,reason) VALUES($1,'captured after cancellation or expiry') ON CONFLICT (order_id) DO NOTHING`, [order.id]);
      }
    } else {
      if (order.payment_refunded_at) outcome = 'already_refunded';
      else {
        const { rows:[marked] } = await c.query('UPDATE orders SET payment_refunded_at=clock_timestamp() WHERE id=$1 RETURNING *',[order.id]);
        if (order.status === 'pending') {
          await cancel(c,marked,'refund arrived before success','payment_webhook');
          outcome = 'refunded_before_capture';
        } else if (order.status === 'cancelled') {
          await c.query('UPDATE payment_issues SET resolved_at=clock_timestamp() WHERE order_id=$1 AND resolved_at IS NULL',[order.id]);
          outcome = 'cancelled_payment_refunded';
        } else {
          await transition(c,marked,'refunded','payment refunded','payment_webhook');
          await addSales(c,marked,await orderLines(c,order.id),marked.payment_refunded_at,-1);
          outcome = 'refunded';
        }
      }
    }
    await c.query('UPDATE payment_events SET outcome=$2 WHERE event_id=$1',[e.id,outcome]);
    return {received:true,outcome};
  });
}

function parseEvent(body) {
  const id = text(body.id,128,'event id');
  if (!['payment.succeeded','payment.failed','payment.refunded'].includes(body.type)) fail(400,'INVALID_EVENT_TYPE');
  const orderId = uuid(body.orderId,'orderId'), paymentReference = uuid(body.paymentReference,'paymentReference');
  const amountCents = integer(body.amountCents,0,5000000000000,'amountCents');
  if (body.currency !== CURRENCY) fail(400,'INVALID_CURRENCY');
  return {id,type:body.type,orderId,paymentReference,amountCents,currency:body.currency};
}

async function addSales(c,order,lines,at,sign) {
  const day = at.toISOString().slice(0,10);
  const shard = parseInt(order.id.slice(-2),16)%32;
  const revenue = Number(order.total_cents)*sign;
  const byProduct = new Map();
  for (const l of lines) byProduct.set(l.product_id,(byProduct.get(l.product_id)??0)+Number(l.net_cents)*sign);
  await c.query(`INSERT INTO sales_daily(day,shard,revenue_cents) VALUES($1,$2,$3)
    ON CONFLICT (day,shard) DO UPDATE SET revenue_cents=sales_daily.revenue_cents+EXCLUDED.revenue_cents`, [day,shard,revenue]);
  for (const [productId,cents] of [...byProduct.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0)) {
    await c.query(`INSERT INTO sales_daily_products(day,product_id,shard,revenue_cents) VALUES($1,$2,$3,$4)
      ON CONFLICT (day,product_id,shard) DO UPDATE SET revenue_cents=sales_daily_products.revenue_cents+EXCLUDED.revenue_cents`, [day,productId,shard,cents]);
  }
}

async function confirmation(c,order) {
  const payload = { to:order.email, orderId:order.id, totalCents:Number(order.total_cents), currency:order.currency };
  await c.query(`INSERT INTO outbox(id,order_id,event_type,payload) VALUES($1,$2,'order.confirmation',$3::jsonb)
    ON CONFLICT (order_id,event_type) DO NOTHING`, [randomUUID(),order.id,JSON.stringify(payload)]);
}
