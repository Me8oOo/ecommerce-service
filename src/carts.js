import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { fail, normalizeItems, text } from './domain.js';

export async function createCart(pool, customerId, body) {
  const email = text(body.email, 254, 'email');
  if (!/^[^\s@,;<>"()\\]+@[^\s@,;<>"()\\]+\.[^\s@,;<>"()\\]+$/.test(email) || /[\r\n]/.test(email)) fail(400, 'INVALID_EMAIL');
  const items = normalizeItems(body.items ?? []);
  const id = randomUUID();
  return tx(pool, async c => {
    await c.query('INSERT INTO carts(id,customer_id,email) VALUES($1,$2,$3)', [id,customerId,email]);
    await storeItems(c, id, items);
    return { id, email, items };
  });
}

export async function getCart(pool, customerId, cartId) {
  return tx(pool, async c => {
    const { rows: [cart] } = await c.query('SELECT id,email FROM carts WHERE id=$1 AND customer_id=$2', [cartId,customerId]);
    if (!cart) fail(404, 'CART_NOT_FOUND');
    const { rows } = await c.query('SELECT variant_id AS "variantId",quantity FROM cart_items WHERE cart_id=$1 ORDER BY variant_id', [cartId]);
    const { rows: [order] } = await c.query('SELECT id FROM orders WHERE cart_id=$1', [cartId]);
    return { ...cart, items: rows, orderId: order?.id ?? null };
  }, { begin: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' });
}

export async function replaceCart(pool, customerId, cartId, body) {
  const items = normalizeItems(body.items);
  return tx(pool, async c => {
    const cart = await lockCart(c, customerId, cartId);
    await assertCartOpen(c, cartId);
    await c.query('DELETE FROM cart_items WHERE cart_id=$1', [cartId]);
    await storeItems(c, cartId, items);
    return { id: cartId, email: cart.email, items };
  });
}

export async function lockCart(c, customerId, cartId) {
  const { rows: [cart] } = await c.query('SELECT * FROM carts WHERE id=$1 AND customer_id=$2 FOR NO KEY UPDATE', [cartId,customerId]);
  if (!cart) fail(404, 'CART_NOT_FOUND');
  return cart;
}

export async function assertCartOpen(c, cartId) {
  const result = await c.query('SELECT id FROM orders WHERE cart_id=$1', [cartId]);
  if (result.rowCount) fail(409, 'CART_ALREADY_CHECKED_OUT');
}

async function storeItems(c, cartId, items) {
  if (items.length) {
    const ids = items.map(i => i.variantId);
    const found = await c.query('SELECT id FROM variants WHERE id=ANY($1::uuid[])', [ids]);
    if (found.rowCount !== ids.length) fail(404, 'VARIANT_NOT_FOUND');
    await c.query(`INSERT INTO cart_items(cart_id,variant_id,quantity)
      SELECT $1::uuid,variant_id,quantity FROM unnest($2::uuid[],$3::integer[]) AS i(variant_id,quantity)`,
      [cartId, ids, items.map(i => i.quantity)]);
  }
}
