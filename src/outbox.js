import { randomUUID } from 'node:crypto';
import { backoffSeconds } from './domain.js';
import { log } from './config.js';
export const MAX_ATTEMPTS = 8;

export async function claimOutbox(pool) {
  await pool.query(`UPDATE outbox SET dead_at=clock_timestamp(),lease_token=NULL,lease_until=NULL,
    last_error=COALESCE(last_error,'lease expired on final attempt')
    WHERE sent_at IS NULL AND dead_at IS NULL AND attempts >= $1 AND lease_until<=statement_timestamp()`, [MAX_ATTEMPTS]);
  const token = randomUUID();
  const { rows:[row] } = await pool.query(`WITH candidate AS (
    SELECT id FROM outbox WHERE sent_at IS NULL AND dead_at IS NULL AND attempts<$2
    AND available_at<=statement_timestamp() AND (lease_until IS NULL OR lease_until<=statement_timestamp())
    ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
  ) UPDATE outbox o SET attempts=o.attempts+1,lease_token=$1,lease_until=clock_timestamp()+interval '60 seconds'
    FROM candidate WHERE o.id=candidate.id RETURNING o.*`, [token,MAX_ATTEMPTS]);
  return row ?? null;
}
export async function deliverOne(pool, send) {
  const job = await claimOutbox(pool);
  if (!job) return false;
  try {
    await send(job);
  } catch (err) {
    const changed = await pool.query(`UPDATE outbox SET lease_token=NULL,lease_until=NULL,
      available_at=clock_timestamp()+make_interval(secs => $3::double precision),
      dead_at=CASE WHEN attempts >= $4 THEN clock_timestamp() ELSE NULL END,last_error=$5
      WHERE id=$1 AND lease_token=$2 AND sent_at IS NULL`, [job.id,job.lease_token,backoffSeconds(job.attempts),MAX_ATTEMPTS,String(err?.code ?? err?.name ?? 'DELIVERY_FAILED').slice(0,200)]);
    log('warn','outbox_delivery_failed',{ id:job.id,attempt:job.attempts,leaseOwned:changed.rowCount===1 });
    return true;
  }
  const result = await pool.query(`UPDATE outbox SET sent_at=clock_timestamp(),lease_token=NULL,lease_until=NULL,last_error=NULL
    WHERE id=$1 AND lease_token=$2 AND sent_at IS NULL`,[job.id,job.lease_token]);
  log(result.rowCount ? 'info' : 'warn',result.rowCount ? 'outbox_sent' : 'outbox_lease_lost',{id:job.id,attempt:job.attempts});
  return true;
}
