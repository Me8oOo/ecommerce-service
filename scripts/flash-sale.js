import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { createPool,tx } from '../src/db.js';
const base=(process.env.BASE_URL??'http://localhost:3000').replace(/\/$/,'');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must point to the API database');
const pool=createPool(process.env.DATABASE_URL,4);
const buyers=500, units=20, productId=randomUUID(), variantId=randomUUID();
const useK6=process.argv.includes('--k6');
function runK6(carts) {
  const result=spawnSync('k6',['run',fileURLToPath(new URL('./flash-sale.k6.js',import.meta.url))],{
    stdio:'inherit',
    env:{PATH:process.env.PATH,BASE_URL:base,FLASH_CARTS:JSON.stringify(carts)},
  });
  if (result.error) throw result.error;
  return result.status===0;
}
async function stockSnapshot() {
  const {rows:[stock]}=await pool.query('SELECT stock_on_hand,reserved,stock_on_hand-reserved AS available FROM variants WHERE id=$1',[variantId]);
  const {rows:[orders]}=await pool.query(`SELECT count(*)::int AS orders,coalesce(sum(i.quantity),0)::int AS units
    FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.variant_id=$1 AND o.status='pending' AND o.reservation_state='active'`,[variantId]);
  const {rows:[allOrders]}=await pool.query('SELECT count(*)::int AS orders FROM order_items WHERE variant_id=$1',[variantId]);
  const pass=stock.stock_on_hand===units&&stock.reserved===units&&stock.available===0&&
    orders.orders===units&&orders.units===units&&allOrders.orders===units;
  return {pass,stock,orders,allOrders:allOrders.orders};
}
async function post(path,customer,body,key) {
  const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Customer-Id':customer,...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
  return {status:response.status,body:await response.json()};
}
try {
  const health=await fetch(base+'/health',{signal:AbortSignal.timeout(10000)});
  assert.equal(health.status,200,'API must be running');
  await tx(pool,async c=>{
    await c.query('INSERT INTO products(id,name,description,category) VALUES($1,$2,$3,$4)',[productId,`Flash sale ${productId}`,'Dedicated load-test fixture','load-test']);
    await c.query('INSERT INTO variants(id,product_id,sku,size,color,price_cents,stock_on_hand) VALUES($1,$2,$3,$4,$5,1000,$6)',[variantId,productId,`FLASH-${variantId}`,'one','black',units]);
  });
  const carts=[];
  for (let offset=0;offset<buyers;offset+=25) {
    const batch=await Promise.all(Array.from({length:Math.min(25,buyers-offset)},async(_,i)=>{
      const customer=`flash-${variantId}-${offset+i}`;
      const r=await post('/carts',customer,{email:`buyer${offset+i}@example.test`,items:[{variantId,quantity:1}]});
      assert.equal(r.status,201,JSON.stringify(r.body));
      return {customer,cartId:r.body.id,key:randomUUID()};
    }));
    carts.push(...batch);
  }
  if (useK6) {
    const httpPass=runK6(carts);
    const snapshot=await stockSnapshot();
    console.log(JSON.stringify({productId,variantId,httpPass,database:snapshot},null,2));
    assert.ok(httpPass&&snapshot.pass,'Flash sale invariant failed');
  } else {
    const start=performance.now();
    const results=await Promise.all(carts.map(async cart=>{
      const t=performance.now();
      try {
        const r=await post('/checkout',cart.customer,{cartId:cart.cartId},cart.key);
        return {...r,durationMs:performance.now()-t};
      } catch (err) { return {status:0,body:{error:{code:err.name}},durationMs:performance.now()-t}; }
    }));
    const elapsed=performance.now()-start;
    const success=results.filter(r=>r.status===201),soldOut=results.filter(r=>r.status===409&&r.body.error?.code==='OUT_OF_STOCK');
    const unexpected=results.filter(r=>r.status!==201&&!(r.status===409&&r.body.error?.code==='OUT_OF_STOCK'));
    const {pass:databasePass,stock,orders,allOrders}=await stockSnapshot();
    const sorted=results.map(r=>r.durationMs).sort((a,b)=>a-b);
    const percentile=p=>Math.round(sorted[Math.ceil(sorted.length*p)-1]);
    const pass=success.length===20&&soldOut.length===480&&unexpected.length===0&&new Set(success.map(r=>r.body.id)).size===20&&
      databasePass;
    console.log(JSON.stringify({test:'500 buyers / 20 units',pass,productId,variantId,buyers,units,success:success.length,soldOut:soldOut.length,
      unexpected:unexpected.length,unexpectedExamples:unexpected.slice(0,5),stock,orders,allOrders,elapsedMs:Math.round(elapsed),
      requestsPerSecond:Math.round(buyers/(elapsed/1000)),p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99)},null,2));
    assert.ok(pass,'Flash sale invariant failed');
  }
} finally { await pool.end(); }
