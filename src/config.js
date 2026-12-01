export function config(env = process.env) {
  const positive = (name, fallback, max = 65535) => {
    const n = Number(env[name] ?? fallback);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`Invalid ${name}`);
    return n;
  };
  for (const key of ['DATABASE_URL', 'ADMIN_TOKEN', 'PAYMENT_WEBHOOK_SECRET']) {
    if (!env[key]) throw new Error(`${key} is required`);
  }
  return {
    databaseUrl: env.DATABASE_URL,
    port: positive('PORT', 3000),
    poolMax: positive('POOL_MAX', 20, 200),
    adminToken: env.ADMIN_TOKEN,
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    smtpHost: env.SMTP_HOST ?? 'localhost',
    smtpPort: positive('SMTP_PORT', 1025),
    mailFrom: env.MAIL_FROM ?? 'orders@example.test',
    workersEnabled: env.WORKERS_ENABLED !== 'false',
  };
}
export function log(level, event, fields = {}) {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }) + '\n');
}
