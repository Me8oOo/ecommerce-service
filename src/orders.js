import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { assertCartOpen, lockCart } from './carts.js';
import { HttpError, fail, uuid, text, promoCode, discountFor, allocateNet, hash, assertTransition } from './domain.js';

export const errorBody = err => ({ error: { code: err.code, message: err.message } });
const ok = (body, status = 200) => ({ status, body });

export async function checkout(pool, customerId, key, body) {
  key = text(key, 128, 'Idempotency-Key');
  const cartId = uuid(body.cartId, 'cartId');
  const code = promoCode(body.promoCode);
  const requestHash = hash(JSON.stringify({cartId,promoCode:code}));
  return tx(pool, async c => {
    const inserted = await c.query(`INSERT INTO idempotency_keys(customer_id,key,request_hash) VALUES($1,$2,$3)
      ON CONFLICT (customer_id,key) DO NOTHING`, [customerId,key,requestHash]);
    if (!inserted.rowCount) {
      const { rows: [stored] } = await c.query('SELECT * FROM idempotency_keys WHERE customer_id=$1 AND key=$2', [customerId,key]);
      if (stored.request_hash !== requestHash) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Key already used for a different checkout');
      if (stored.response_status === null) throw new Error('incomplete committed idempotency record');
      return ok(stored.response_body,stored.response_status);
    }
    await c.query('SAVEPOINT checkout_work');
    let result;
    try { result = ok(await placeOrder(c,customerId,cartId,code),201); }
    catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) throw err;
      await c.query('ROLLBACK TO SAVEPOINT checkout_work');
      result = ok(errorBody(err),err.status);
    }
    await c.query('RELEASE SAVEPOINT checkout_work');
    const { rows: [stored] } = await c.query(`UPDATE idempotency_keys SET response_status=$3,response_body=$4::jsonb
      WHERE customer_id=$1 AND key=$2 RETURNING response_status,response_body`, [customerId,key,result.status,JSON.stringify(result.body)]);
    return ok(stored.response_body,stored.response_status);
  });
}

async function placeOrder(c, customerId, cartId, code) {
  const cart = await lockCart(c, customerId, cartId);
  await assertCartOpen(c, cartId);
  const { rows: items } = await c.query('SELECT variant_id,quantity FROM cart_items WHERE cart_id=$1 ORDER BY variant_id', [cartId]);
  if (!items.length) fail(422, 'EMPTY_CART');
  const quantities = new Map(items.map(i => [i.variant_id, i.quantity]));
  const variants = await lockVariants(c, items.map(i => i.variant_id));
  const lines = variants.map(v => ({ ...v, quantity: quantities.get(v.id) }));
  for (const line of lines) {
    const available = line.stock_on_hand - line.reserved;
    if (available < line.quantity) fail(409, 'OUT_OF_STOCK', `Insufficient stock for ${line.sku}`);
  }
  const promo = code ? await claimPromo(c, code) : null;
  const subtotal = lines.reduce((sum,l) => sum + l.price_cents*l.quantity, 0);
  const discount = discountFor(subtotal,promo);
  const allocated = allocateNet(lines,discount);
  for (const line of allocated) {
    const changed = await c.query(`UPDATE variants SET reserved=reserved+$2 WHERE id=$1 AND stock_on_hand-reserved >= $2`, [line.id, line.quantity]);
    if (!changed.rowCount) fail(409, 'OUT_OF_STOCK');
  }
  const id = randomUUID(), reference = randomUUID();
  const { rows: [order] } = await c.query(`INSERT INTO orders(id,cart_id,customer_id,email,status,reservation_state,expires_at,
    payment_reference,promo_code,subtotal_cents,discount_cents,total_cents)
    VALUES($1,$2,$3,$4,'pending','active',clock_timestamp()+interval '15 minutes',$5,$6,$7,$8,$9) RETURNING *`,
    [id,cartId,customerId,cart.email,reference,code,subtotal,discount,subtotal-discount]);
  for (const line of allocated) {
    await c.query(`INSERT INTO order_items(order_id,variant_id,product_id,sku,product_name,size,color,quantity,unit_price_cents,net_cents)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, line.id, line.product_id, line.sku, line.product_name, line.size, line.color, line.quantity, line.price_cents, line.net_cents]);
  }
  await history(c,id,null,'pending','checkout','customer');
  return { ...publicOrder(order), items: allocated.map(publicLine) };
}

async function claimPromo(c, code) {
  const result = await c.query('SELECT * FROM promos WHERE code=$1 FOR NO KEY UPDATE', [code]);
  const promo = result.rows[0];
  if (!promo) fail(422, 'PROMO_INVALID');
  const claim = await c.query(`UPDATE promos SET claimed_uses=claimed_uses+1 WHERE code=$1 AND expires_at>clock_timestamp()
    AND claimed_uses<usage_limit RETURNING code`, [code]);
  if (!claim.rowCount) fail(409, 'PROMO_UNAVAILABLE', 'Promo expired or usage limit reached');
  return promo;
}

export async function getOrder(pool,customerId,id) {
  return tx(pool, async c => {
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id=$1 AND customer_id=$2', [id,customerId]);
    if (!order) fail(404,'ORDER_NOT_FOUND');
    const lines = await orderLines(c,id);
    const { rows: trail } = await c.query(`SELECT from_status AS "from",to_status AS "to",reason,actor,changed_at AS "changedAt"
      FROM order_history WHERE order_id=$1 ORDER BY id`, [id]);
    return { ...publicOrder(order), items: lines.map(publicLine), history: trail };
  }, { begin:'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' });
}

export async function staffTransition(pool,id,body) {
  if (!['shipped','delivered','cancelled'].includes(body.status)) fail(400,'STAFF_TRANSITION_NOT_ALLOWED','Only shipped, delivered, or cancelled can be set by staff');
  return tx(pool, async c => {
    const order = await getLockedOrder(c,id);
    const updated = body.status === 'cancelled' ? await cancel(c,order,'staff cancellation','staff') : await transition(c,order,body.status,'fulfillment','staff');
    return publicOrder(updated);
  });
}

export async function expireOne(pool) {
  return tx(pool, async c => {
    const { rows: [order] } = await c.query(`SELECT * FROM orders WHERE status='pending' AND expires_at<=statement_timestamp()
      ORDER BY expires_at,id LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED`);
    if (!order) return false;
    await cancel(c,order,'reservation expired','expiry_worker');
    return true;
  });
}

export async function cancel(c,order,reason,actor) {
  assertTransition(order.status,'cancelled');
  await settleStock(c,order,false);
  return transition(c,order,'cancelled',reason,actor);
}

export async function settleStock(c,order,consume) {
  if (order.status !== 'pending' || order.reservation_state !== 'active') throw new Error('reservation invariant');
  const lines = await orderLines(c,order.id);
  await lockVariants(c,lines.map(l => l.variant_id));
  for (const l of lines) {
    const changed = await c.query(`UPDATE variants SET reserved=reserved-$2,stock_on_hand=stock_on_hand-${consume ? '$2' : '0'}
      WHERE id=$1 AND reserved >= $2`, [l.variant_id,l.quantity]);
    if (!changed.rowCount) throw new Error('reservation counter invariant');
  }
  if (!consume && order.promo_code) {
    const changed = await c.query('UPDATE promos SET claimed_uses=claimed_uses-1 WHERE code=$1 AND claimed_uses>0', [order.promo_code]);
    if (!changed.rowCount) throw new Error('promo counter invariant');
  }
  return lines;
}

export async function transition(c,order,to,reason,actor) {
  assertTransition(order.status,to);
  const reservation = to === 'paid' ? 'consumed' : to === 'cancelled' ? 'released' : order.reservation_state;
  const { rows: [updated] } = await c.query(`UPDATE orders SET status=$2,reservation_state=$3,
    paid_at=CASE WHEN $2='paid' THEN clock_timestamp() ELSE paid_at END WHERE id=$1 RETURNING *`, [order.id,to,reservation]);
  await history(c,order.id,order.status,to,reason,actor);
  return updated;
}

async function lockVariants(c, ids) {
  const result = await c.query(`SELECT v.id,v.product_id,v.sku,v.size,v.color,v.price_cents,v.stock_on_hand,v.reserved,p.name AS product_name
    FROM variants v JOIN products p ON p.id=v.product_id WHERE v.id=ANY($1::uuid[])
    ORDER BY v.id FOR NO KEY UPDATE OF v`, [ids]);
  if (result.rowCount !== ids.length) fail(404, 'VARIANT_NOT_FOUND');
  return result.rows;
}

export async function getLockedOrder(c,id) {
  const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [id]);
  if (!order) fail(404,'ORDER_NOT_FOUND');
  return order;
}

export async function orderLines(c,id) {
  const { rows } = await c.query('SELECT * FROM order_items WHERE order_id=$1 ORDER BY variant_id', [id]);
  return rows;
}

async function history(c, orderId, from, to, reason, actor) {
  await c.query('INSERT INTO order_history(order_id,from_status,to_status,reason,actor) VALUES($1,$2,$3,$4,$5)', [orderId,from,to,reason,actor]);
}

function publicOrder(order) {
  return {
    id: order.id, cartId: order.cart_id, status: order.status, reservationState: order.reservation_state,
    expiresAt: order.expires_at.toISOString(), paymentReference: order.payment_reference,
    promoCode: order.promo_code, subtotalCents: Number(order.subtotal_cents), discountCents: Number(order.discount_cents),
    totalCents: Number(order.total_cents), currency: order.currency, createdAt: order.created_at.toISOString(),
    paidAt: order.paid_at?.toISOString() ?? null
  };
}

function publicLine(l) {
  return { variantId:l.variant_id ?? l.id, productId:l.product_id, sku:l.sku, productName:l.product_name,
    size:l.size, color:l.color, quantity:l.quantity, unitPriceCents:l.unit_price_cents ?? l.price_cents, netCents:Number(l.net_cents) };
}
