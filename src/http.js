import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { products,reports } from './catalog.js';
import { createCart, replaceCart, getCart } from './carts.js';
import { checkout, getOrder, staffTransition, errorBody } from './orders.js';
import { paymentWebhook } from './payments.js';
import { HttpError,fail,text,uuid,sign,safeEqual } from './domain.js';
import { log } from './config.js';

const MAX_BODY_BYTES = 65536;
async function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) fail(415,'JSON_REQUIRED');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) { req.resume(); fail(413,'BODY_TOO_LARGE'); }
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of req) {
      length += chunk.length;
      if (length <= MAX_BODY_BYTES) chunks.push(chunk);
    }
  } catch (err) {
    if (req.aborted) fail(400, 'REQUEST_ABORTED');
    throw err;
  }
  if (length > MAX_BODY_BYTES) fail(413, 'BODY_TOO_LARGE');
  const raw = Buffer.concat(chunks);
  let body;
  try { body=JSON.parse(raw.toString('utf8')); } catch { fail(400,'INVALID_JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400,'INVALID_BODY');
  return {raw,body};
}
function send(res,status,body,requestId) {
  if (res.destroyed || res.writableEnded) return;
  const json=JSON.stringify(body);
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(json),
    'Cache-Control':'no-store','X-Request-Id':requestId,'X-Content-Type-Options':'nosniff'});
  res.end(json);
}
function customer(req) { return text(req.headers['x-customer-id'],128,'X-Customer-Id'); }
function staff(req,config) {
  if (!safeEqual(req.headers.authorization,`Bearer ${config.adminToken}`)) fail(401,'UNAUTHORIZED');
}
function webhook(req,raw,config) {
  const signature=req.headers['x-payment-signature'];
  if (!safeEqual(signature,`sha256=${sign(raw,config.webhookSecret)}`)) fail(401,'INVALID_SIGNATURE');
}
export function createHttpServer(pool,config,{logger=log}={}) {
  const server=createServer(async (req,res)=>{
    const requestId=randomUUID(),start=performance.now();
    let route='unmatched';
    try {
      const {pathname,searchParams}=new URL(req.url,'http://localhost');
      const method=req.method;
      let result, status=200,match;
      if (method==='GET' && pathname==='/health') {
        route='health'; await pool.query('SELECT 1'); result={ok:true};
      } else if (method==='GET' && pathname==='/products') {
        route='catalog'; result=await products(pool,searchParams);
      } else if (method==='POST' && pathname==='/carts') {
        route='create_cart'; const id=customer(req); const {body}=await readBody(req);
        result=await createCart(pool,id,body); status=201;
      } else if (method==='GET' && (match=pathname.match(/^\/carts\/([^/]+)$/))) {
        route='get_cart'; result=await getCart(pool,customer(req),uuid(match[1],'cartId'));
      } else if (method==='PUT' && (match=pathname.match(/^\/carts\/([^/]+)\/items$/))) {
        route='replace_cart_items'; const id=customer(req); const {body}=await readBody(req);
        result=await replaceCart(pool,id,uuid(match[1],'cartId'),body);
      } else if (method==='POST' && pathname==='/checkout') {
        route='checkout'; const id=customer(req); const {body}=await readBody(req);
        const response=await checkout(pool,id,req.headers['idempotency-key'],body);
        result=response.body; status=response.status;
      } else if (method==='GET' && (match=pathname.match(/^\/orders\/([^/]+)$/))) {
        route='get_order'; result=await getOrder(pool,customer(req),uuid(match[1],'orderId'));
      } else if (method==='POST' && (match=pathname.match(/^\/orders\/([^/]+)\/transitions$/))) {
        route='staff_transition'; staff(req,config); const {body}=await readBody(req);
        result=await staffTransition(pool,uuid(match[1],'orderId'),body);
      } else if (method==='POST' && pathname==='/webhooks/payment') {
        route='payment_webhook'; const {raw,body}=await readBody(req); webhook(req,raw,config);
        result=await paymentWebhook(pool,body);
      } else if (method==='GET' && pathname==='/reports/sales') {
        route='sales_report'; staff(req,config); result=await reports(pool,searchParams);
      } else fail(404,'NOT_FOUND');
      send(res,status,result,requestId);
    } catch (err) {
      if (err instanceof HttpError) send(res,err.status,errorBody(err),requestId);
      else if (['55P03','57014','40P01','40001','53300','57P01','08006'].includes(err.code)) {
        res.setHeader('Retry-After','1');
        send(res,503,{error:{code:'TEMPORARILY_UNAVAILABLE',message:'Retry with the same idempotency key'}},requestId);
        logger('warn','transient_database_error',{requestId,route,code:err.code});
      } else {
        logger('error','request_error',{requestId,route,code:err.code ?? err.name});
        send(res,500,{error:{code:'INTERNAL_ERROR',message:'Unexpected server error'}},requestId);
      }
    } finally {
      if (!req.readableEnded) req.resume();
      logger('info','http_request',{requestId,method:req.method,route,status:res.statusCode,durationMs:Math.round((performance.now()-start)*100)/100});
    }
  });
  server.requestTimeout=30000;
  server.headersTimeout=15000;
  server.keepAliveTimeout=5000;
  return server;
}
