import { createHash, timingSafeEqual, createHmac } from 'node:crypto';

export const CURRENCY = 'AED';

export class HttpError extends Error {
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function fail(status, code, message) { throw new HttpError(status, code, message); }
export const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export function uuid(value, field) {
  if (!isUuid(value)) fail(400, 'INVALID_UUID', `${field} must be a UUID`);
  return value.toLowerCase();
}
export function integer(value, min, max, field) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, 'INVALID_NUMBER', `${field} must be an integer between ${min} and ${max}`);
  return value;
}
export function text(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, 'INVALID_TEXT', `${field} must be a nonempty string (max ${max})`);
  return value.trim();
}
export function promoCode(value) {
  return value == null ? null : text(value, 64, 'promoCode').toUpperCase();
}
export function normalizeItems(items) {
  if (!Array.isArray(items) || items.length > 50) fail(400, 'INVALID_ITEMS', 'items must be an array of at most 50 lines');
  const merged = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') fail(400, 'INVALID_ITEMS');
    const id = uuid(item.variantId, 'variantId');
    const quantity = integer(item.quantity, 1, 1000, 'quantity');
    merged.set(id, integer((merged.get(id) ?? 0) + quantity, 1, 1000, 'combined quantity'));
  }
  return [...merged.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([variantId, quantity]) => ({ variantId, quantity }));
}
export function discountFor(subtotal, promo) {
  if (!promo) return 0;
  const discount = promo.kind === 'percentage' ? (BigInt(subtotal) * BigInt(promo.value)) / 100n : BigInt(promo.value);
  return Number(discount > BigInt(subtotal) ? BigInt(subtotal) : discount);
}
export function allocateNet(lines, discount) {
  const gross = lines.map(l => BigInt(l.quantity) * BigInt(l.price_cents));
  const subtotal = gross.reduce((sum, value) => sum + value, 0n);
  if (subtotal <= 0n || discount < 0 || BigInt(discount) > subtotal) throw new Error('invalid allocation');
  const parts = gross.map((value, i) => ({ i, amount: value * BigInt(discount) / subtotal, remainder: value * BigInt(discount) % subtotal }));
  const remaining = Number(BigInt(discount) - parts.reduce((sum, p) => sum + p.amount, 0n));
  const ranked = [...parts].sort((a,b) => a.remainder === b.remainder ? a.i-b.i : a.remainder > b.remainder ? -1 : 1);
  for (let i = 0; i < remaining; i++) ranked[i].amount++;
  return lines.map((line, i) => ({ ...line, net_cents: Number(gross[i] - parts[i].amount) }));
}
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export const sign = (raw, secret) => createHmac('sha256', secret).update(raw).digest('hex');
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
export const transitions = Object.freeze({ pending: ['paid', 'cancelled'], paid: ['shipped', 'refunded'], shipped: ['delivered', 'refunded'], delivered: ['refunded'], cancelled: [], refunded: [] });
export function assertTransition(from, to) {
  if (!transitions[from]?.includes(to)) fail(409, 'INVALID_TRANSITION', `Cannot move ${from} to ${to}`);
}
export function isoDay(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) fail(400, 'INVALID_DATE', `${field} must be YYYY-MM-DD`);
  const d = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,10) !== value) fail(400, 'INVALID_DATE', `${field} is not a valid date`);
  return value;
}
export function backoffSeconds(attempt) { return Math.min(3600, 2 ** Math.min(20, attempt) * 5); }
