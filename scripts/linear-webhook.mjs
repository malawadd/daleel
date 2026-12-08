import { readFile } from 'node:fs/promises';
import { LINEAR_ISSUE_CREATED_PATH, listenLinearWebhook } from '../dist/connectors/linear.js';

async function run(env) {
  const host = env.DALEEL_LINEAR_HOST ?? '127.0.0.1';
  const port = env.DALEEL_LINEAR_PORT ?? '4416';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) throw new Error('Set DALEEL_LINEAR_PORT to a valid TCP port.');
  const certPath = env.DALEEL_LINEAR_TLS_CERT;
  const keyPath = env.DALEEL_LINEAR_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both DALEEL_LINEAR_TLS_CERT and DALEEL_LINEAR_TLS_KEY.');
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Linear TLS certificate or key cannot be read.');
    }
  }

  const server = await listenLinearWebhook({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    signingSecret: env.DALEEL_LINEAR_SIGNING_SECRET,
    organizationId: env.DALEEL_LINEAR_ORGANIZATION_ID,
    webhookId: env.DALEEL_LINEAR_WEBHOOK_ID,
    teamId: env.DALEEL_LINEAR_TEAM_ID,
    host, port: Number(port), tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Daleel Linear webhook listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${LINEAR_ISSUE_CREATED_PATH}`);
  const stop = () => server.close((error) => { if (error) process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

try {
  await run(process.env);
} catch (error) {
  console.error(error.code === 'ERR_INVALID_URL' ? 'Set DALEEL_OPERATIONS_URL to a valid loopback HTTP origin.' : error.message);
  process.exitCode = 1;
}
