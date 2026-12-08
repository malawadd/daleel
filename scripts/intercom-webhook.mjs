import { readFile } from 'node:fs/promises';
import { INTERCOM_TICKET_CREATED_PATH, listenIntercomWebhook } from '../dist/connectors/intercom.js';

async function run(env) {
  const host = env.DALEEL_INTERCOM_HOST ?? '127.0.0.1';
  const port = env.DALEEL_INTERCOM_PORT ?? '4413';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) throw new Error('Set DALEEL_INTERCOM_PORT to a valid TCP port.');
  const certPath = env.DALEEL_INTERCOM_TLS_CERT;
  const keyPath = env.DALEEL_INTERCOM_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both DALEEL_INTERCOM_TLS_CERT and DALEEL_INTERCOM_TLS_KEY.');
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Intercom TLS certificate or key cannot be read.');
    }
  }

  const server = await listenIntercomWebhook({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    clientSecret: env.DALEEL_INTERCOM_CLIENT_SECRET,
    appId: env.DALEEL_INTERCOM_APP_ID,
    ticketTypeId: env.DALEEL_INTERCOM_TICKET_TYPE_ID,
    host,
    port: Number(port),
    tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Daleel Intercom webhook listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${INTERCOM_TICKET_CREATED_PATH}`);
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
