import { once } from 'node:events';
import { config,log } from './config.js';
import { createPool } from './db.js';
import { createHttpServer } from './http.js';
import { setTimeout as sleep } from 'node:timers/promises';
import nodemailer from 'nodemailer';
import { promisify } from 'node:util';
import { expireOne } from './orders.js';
import { deliverOne } from './outbox.js';
function createMailer(config) {
  const transport = nodemailer.createTransport({ host:config.smtpHost,port:config.smtpPort,secure:false,
    connectionTimeout:10000,greetingTimeout:10000,socketTimeout:10000 });
  return {
    async send(job) {
      if (job.event_type !== 'order.confirmation') throw new Error('Unknown outbox event type');
      const { to,orderId,totalCents,currency } = job.payload;
      const result = await transport.sendMail({ from:config.mailFrom,to,
        messageId:`<${job.id}@orders.example.test>`,
        subject:`Order ${orderId} confirmed`,
        text:`Your payment has been confirmed.\nOrder: ${orderId}\nTotal: ${currency} ${(totalCents/100).toFixed(2)}\nThank you for your purchase.` });
      if (!result.accepted?.length) throw new Error('No email recipient accepted');
    },
    close() { transport.close(); }
  };
}

function startWorkers(pool, send, signal) {
  async function loop(name, task) {
    while (!signal.aborted) {
      let delay = 1000;
      try { if (await task()) delay = 10; }
      catch (err) {
        log('error','worker_error',{worker:name,code:err.code ?? err.name});
        delay = 2000;
      }
      if (!signal.aborted) {
        try { await sleep(delay,undefined,{signal}); }
        catch (err) { if (err.name !== 'AbortError') throw err; }
      }
    }
  }
  return Promise.all([loop('reservation_expiry',()=>expireOne(pool)),loop('outbox',()=>deliverOne(pool,send))]);
}

const settings=config(),pool=createPool(settings.databaseUrl,settings.poolMax);
const abort=new AbortController(),mailer=createMailer(settings);
let server, workers=Promise.resolve(), stopping=false;
async function shutdown(signal,exitCode=0) {
  if (stopping) return;
  stopping=true;
  log('info','shutdown_started',{signal});
  abort.abort();
  const closed=server?.listening ? promisify(server.close).call(server) : undefined;
  const settled=await Promise.allSettled([closed,workers]);
  if (settled.some(r=>r.status==='rejected')) exitCode=1;
  mailer.close();
  await pool.end();
  process.exitCode=exitCode;
  log('info','shutdown_complete',{exitCode});
}
try {
  await pool.query('SELECT 1');
  server=createHttpServer(pool,settings);
  server.listen(settings.port,'0.0.0.0');
  await once(server,'listening');
  if (settings.workersEnabled) workers=startWorkers(pool,mailer.send,abort.signal);
  workers.catch(err=>{log('error','worker_fatal',{code:err.code??err.name});void shutdown('worker_fatal',1);});
  process.once('SIGTERM',()=>void shutdown('SIGTERM'));
  process.once('SIGINT',()=>void shutdown('SIGINT'));
  log('info','server_started',{port:settings.port,workersEnabled:settings.workersEnabled});
} catch (err) {
  log('error','startup_failed',{code:err.code??err.name,message:err.message});
  await shutdown('startup_failure',1);
}
