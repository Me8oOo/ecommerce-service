import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { log } from './config.js';
export function createPool(connectionString, max = 20) {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000,
    options: '-c timezone=UTC -c statement_timeout=20000 -c lock_timeout=15000 -c idle_in_transaction_session_timeout=25000' });
  pool.on('error', err => log('error', 'database_idle_error', { code: err.code, message: err.message }));
  return pool;
}
export async function tx(pool, work, { retries = 3, begin = 'BEGIN' } = {}) {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let destroy = false;
    try {
      await client.query(begin);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { destroy = true; }
      if (attempt >= retries || !['40P01', '40001'].includes(err.code)) throw err;
      log('warn', 'transaction_retry', { code: err.code, attempt: attempt + 1 });
    } finally { client.release(destroy); }
    await sleep(10 * 2 ** attempt + Math.random() * 15);
  }
}
