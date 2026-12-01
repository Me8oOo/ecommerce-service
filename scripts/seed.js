import { createPool, tx } from '../src/db.js';
import { pathToFileURL } from 'node:url';
export const ids = {
  shirt: '10000000-0000-4000-8000-000000000001', shoes: '10000000-0000-4000-8000-000000000002',
  small: '20000000-0000-4000-8000-000000000001', medium: '20000000-0000-4000-8000-000000000002', sneaker: '20000000-0000-4000-8000-000000000003'
};
export async function seed(pool) {
  await tx(pool, async c => {
    await c.query(`INSERT INTO products(id,name,description,category) VALUES
      ($1,'Cotton T-shirt','Soft organic cotton everyday shirt','clothing'),
      ($2,'Trail Sneakers','Lightweight running and walking shoes','footwear') ON CONFLICT (id) DO NOTHING`, [ids.shirt, ids.shoes]);
    await c.query(`INSERT INTO variants(id,product_id,sku,size,color,price_cents,stock_on_hand) VALUES
      ($1,$4,'TEE-S-BLK','S','black',1999,20), ($2,$4,'TEE-M-WHT','M','white',2499,100),
      ($3,$5,'SHOE-42-GRY','42','grey',7999,100) ON CONFLICT (id) DO NOTHING`, [ids.small, ids.medium, ids.sneaker, ids.shirt, ids.shoes]);
    await c.query(`INSERT INTO promos(code,kind,value,expires_at,usage_limit) VALUES
      ('SAVE10','percentage',10,clock_timestamp()+interval '30 days',100),
      ('LESS5','fixed',500,clock_timestamp()+interval '30 days',5) ON CONFLICT (code) DO NOTHING`);
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const pool = createPool(process.env.DATABASE_URL);
  try { await seed(pool); console.log(JSON.stringify({event:'seed_complete', ids})); } finally { await pool.end(); }
}
