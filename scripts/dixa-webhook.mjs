import { readFile } from 'node:fs/promises';
import { DIXA_TAG_ADDED_PATH, listenDixaWebhook } from '../dist/connectors/dixa.js';

async function run(env) {
  const host = env.DALEEL_DIXA_HOST ?? '127.0.0.1';
  const port = env.DALEEL_DIXA_PORT ?? '4414';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) throw new Error('Set DALEEL_DIXA_PORT to a valid TCP port.');
  const certPath = env.DALEEL_DIXA_TLS_CERT;
  const keyPath = env.DALEEL_DIXA_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both DALEEL_DIXA_TLS_CERT and DALEEL_DIXA_TLS_KEY.');
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Dixa TLS certificate or key cannot be read.');
    }
  }

  const server = await listenDixaWebhook({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    signingSecret: env.DALEEL_DIXA_SIGNING_SECRET,
    subscriptionId: env.DALEEL_DIXA_SUBSCRIPTION_ID,
    organizationId: env.DALEEL_DIXA_ORGANIZATION_ID,
    tag: env.DALEEL_DIXA_TAG,
    queueId: env.DALEEL_DIXA_QUEUE_ID,
    host, port: Number(port), tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Daleel Dixa webhook listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${DIXA_TAG_ADDED_PATH}`);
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
