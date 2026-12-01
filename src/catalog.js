import { CURRENCY, fail, hash, integer, text, uuid, isoDay } from './domain.js';
import { tx } from './db.js';

function paramInt(params, name, min, max, fallback = null) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'INVALID_NUMBER', `${name} must be an integer`);
  return integer(Number(raw), min, max, name);
}
export async function products(pool, params) {
  const q = params.has('q') ? text(params.get('q'), 200, 'q') : null;
  const category = params.has('category') ? text(params.get('category'), 100, 'category') : null;
  const min = paramInt(params, 'minPrice', 0, 100000000);
  const max = paramInt(params, 'maxPrice', 0, 100000000);
  const limit = paramInt(params, 'limit', 1, 100, 20);
  const inStock = params.get('inStock');
  if (inStock !== null && !['true','false'].includes(inStock)) fail(400, 'INVALID_FILTER', 'inStock must be true or false');
  if (min !== null && max !== null && min > max) fail(400, 'INVALID_FILTER', 'minPrice exceeds maxPrice');
  const fingerprint = hash(JSON.stringify([q, category, min, max, inStock]));
  let after = null;
  if (params.has('cursor')) {
    try {
      const token = text(params.get('cursor'), 512, 'cursor');
      const cursor = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      if (cursor.f !== fingerprint) throw new Error('filter mismatch');
      after = uuid(cursor.id, 'cursor.id');
    } catch { fail(400, 'INVALID_CURSOR', 'Invalid cursor or different filters'); }
  }
  const values = [];
  const bind = value => { values.push(value); return `$${values.length}`; };
  const filters = ['v.product_id=p.id'];
  if (min !== null) filters.push(`v.price_cents >= ${bind(min)}`);
  if (max !== null) filters.push(`v.price_cents <= ${bind(max)}`);
  if (inStock === 'true') filters.push('v.stock_on_hand > v.reserved');
  if (inStock === 'false') filters.push('v.stock_on_hand = v.reserved');
  const variantWhere = filters.join(' AND ');
  const productWhere = [`EXISTS (SELECT 1 FROM variants v WHERE ${variantWhere})`];
  if (q) productWhere.push(`p.search_document @@ websearch_to_tsquery('english', ${bind(q)})`);
  if (category) productWhere.push(`p.category = ${bind(category)}`);
  if (after) productWhere.push(`p.id > ${bind(after)}::uuid`);
  const { rows } = await pool.query(`SELECT p.id,p.name,p.description,p.category,
    (SELECT jsonb_agg(jsonb_build_object('id',v.id,'sku',v.sku,'size',v.size,'color',v.color,
       'priceCents',v.price_cents,'availableStock',v.stock_on_hand-v.reserved) ORDER BY v.id)
     FROM variants v WHERE ${variantWhere}) AS variants
    FROM products p WHERE ${productWhere.join(' AND ')} ORDER BY p.id LIMIT ${bind(limit+1)}`, values);
  const hasMore = rows.length > limit;
  const data = rows.slice(0, limit);
  const nextCursor = hasMore ? Buffer.from(JSON.stringify({ id: data.at(-1).id, f: fingerprint })).toString('base64url') : null;
  return { data, nextCursor };
}
export async function reports(pool, params) {
  const from = isoDay(params.get('from'), 'from');
  const to = isoDay(params.get('to'), 'to');
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (days < 0 || days > 3660) fail(400, 'INVALID_RANGE', 'Date range must be ordered and at most 3661 days');
  return tx(pool, async c => {
    const daily = await c.query(`SELECT to_char(d.day,'YYYY-MM-DD') AS day, COALESCE(s.revenue,0)::text AS "revenueCents"
      FROM generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day') d(day)
      LEFT JOIN (SELECT day, SUM(revenue_cents) AS revenue FROM sales_daily WHERE day BETWEEN $1::date AND $2::date GROUP BY day) s
      ON s.day=d.day::date ORDER BY d.day`, [from, to]);
    const top = await c.query(`SELECT p.id AS "productId",p.name,t.revenue::text AS "revenueCents"
      FROM (SELECT product_id,SUM(revenue_cents) AS revenue FROM sales_daily_products
      WHERE day BETWEEN $1::date AND $2::date GROUP BY product_id ORDER BY revenue DESC,product_id LIMIT 10) t
      JOIN products p ON p.id=t.product_id ORDER BY t.revenue DESC,p.id`, [from, to]);
    return { from, to, currency: CURRENCY, daily: daily.rows, topProducts: top.rows };
  }, { begin: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' });
}
