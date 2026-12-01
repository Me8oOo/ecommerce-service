import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateNet,discountFor,normalizeItems,assertTransition,transitions,isoDay,sign,safeEqual,backoffSeconds,hash } from '../src/domain.js';
const a='00000000-0000-4000-8000-000000000001', b='00000000-0000-4000-8000-000000000002';

test('cart lines are canonical, duplicates merged and sorted',()=>{
  assert.deepEqual(normalizeItems([{variantId:b,quantity:2},{variantId:a,quantity:1},{variantId:b,quantity:3}]),[{variantId:a,quantity:1},{variantId:b,quantity:5}]);
  assert.throws(()=>normalizeItems([{variantId:a,quantity:999},{variantId:a,quantity:2}]),{code:'INVALID_NUMBER'});
  assert.throws(()=>normalizeItems([{variantId:'bad',quantity:1}]),{code:'INVALID_UUID'});
  assert.throws(()=>normalizeItems([{variantId:a,quantity:0}]),{code:'INVALID_NUMBER'});
});
test('percentage is rounded down; fixed discounts are capped at subtotal',()=>{
  assert.equal(discountFor(1999,{kind:'percentage',value:10}),199);
  assert.equal(discountFor(100,{kind:'fixed',value:500}),100);
  assert.equal(discountFor(100,null),0);
  assert.equal(discountFor(5_000_000_000_000,{kind:'percentage',value:99}),4_950_000_000_000);
});
test('largest remainder allocation conserves cents with deterministic tie-breaks',()=>{
  const lines=[{id:a,quantity:1,price_cents:100},{id:b,quantity:1,price_cents:100}];
  assert.deepEqual(allocateNet(lines,1).map(l=>l.net_cents),[99,100]);
  assert.deepEqual(allocateNet(lines,200).map(l=>l.net_cents),[0,0]);
  assert.deepEqual(allocateNet(lines,0).map(l=>l.net_cents),[100,100]);
});
test('allocation conserves money at maximum quantity and price, without unsafe intermediate multiplication',()=>{
  const lines=Array.from({length:50},(_,i)=>({id:String(i),quantity:1000,price_cents:100_000_000-i}));
  const gross=lines.reduce((sum,l)=>sum+l.quantity*l.price_cents,0);
  for (const discount of [1,12345,Math.floor(gross*.99),gross]) {
    const net=allocateNet(lines,discount);
    assert.equal(net.reduce((sum,l)=>sum+l.net_cents,0),gross-discount);
    for(const l of net) assert.ok(l.net_cents>=0&&l.net_cents<=l.quantity*l.price_cents);
  }
});
test('all lifecycle edges are explicitly allowed or rejected',()=>{
  const statuses=Object.keys(transitions);
  const allowed=new Set(['pending:paid','pending:cancelled','paid:shipped','paid:refunded','shipped:delivered','shipped:refunded','delivered:refunded']);
  for(const from of statuses) for(const to of statuses) {
    if(allowed.has(`${from}:${to}`)) assert.doesNotThrow(()=>assertTransition(from,to));
    else assert.throws(()=>assertTransition(from,to),{code:'INVALID_TRANSITION'});
  }
});
test('strict calendar dates reject impossible days',()=>{
  assert.equal(isoDay('2024-02-29','from'),'2024-02-29');
  for(const day of ['2025-02-29','2026-02-30','2026-13-01','2026-1-01','0000-01-01',null]) assert.throws(()=>isoDay(day,'from'),{code:'INVALID_DATE'});
});
test('raw webhook HMAC rejects altered bytes and unequal lengths',()=>{
  const raw=Buffer.from('{"id":"evt1"}');
  const signature=sign(raw,'secret');
  assert.equal(sign('Hi There',Buffer.alloc(20,0x0b)),'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
  assert.ok(safeEqual(signature,sign(raw,'secret')));
  assert.ok(!safeEqual(signature,sign(Buffer.from('{"id":"evt2"}'),'secret')));
  assert.ok(!safeEqual(signature,'x'));
  assert.ok(!safeEqual(undefined,signature));
  assert.equal(hash('abc'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
test('outbox exponential retry delay is bounded',()=>{
  assert.deepEqual([1,2,3,4].map(backoffSeconds),[10,20,40,80]);
  assert.equal(backoffSeconds(20),3600);
});
