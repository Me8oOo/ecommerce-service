import { pathToFileURL } from "node:url";
import { readdir, readFile } from 'node:fs/promises';
import { createPool, tx } from '../src/db.js';
import { hash } from '../src/domain.js';

export async function migrate(pool) {
  const dir = new URL('../migrations/', import.meta.url);
  const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
  await tx(pool, async c => {
    await c.query('SELECT pg_advisory_xact_lock(817263901)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of files) {
      const sql = await readFile(new URL(name, dir), 'utf8');
      const checksum = hash(sql);
      const { rows: [existing] } = await c.query('SELECT checksum FROM schema_migrations WHERE name=$1', [name]);
      if (existing) {
        const matchesBeforeCommentRemoval = name === '001_initial.sql' &&
          checksum === '4ee3d86146eda73814bfac29515d2943d6c452037c7c1d44ea231615ff1f7b88' &&
          existing.checksum === '635b894e378af08e212a64f1a3f6908061b8bc7b8e04b6f0113b5bb20effdec5';
        if (existing.checksum !== checksum && !matchesBeforeCommentRemoval) throw new Error(`Applied migration changed: ${name}`);
        continue;
      }
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2)', [name, checksum]);
      console.log(JSON.stringify({ event: 'migration_applied', name }));
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = createPool(process.env.DATABASE_URL);
  try { if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required'); await migrate(pool); }
  finally { await pool.end(); }
}
