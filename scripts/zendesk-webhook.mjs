import { readFile } from 'node:fs/promises';
import { listenZendeskWebhook, ZENDESK_TICKET_CREATED_PATH, ZENDESK_TICKET_CREATED_TRIGGER_PATH } from '../dist/connectors/zendesk.js';

async function run(env) {
  const host = env.DALEEL_ZENDESK_HOST ?? '127.0.0.1';
  const port = env.DALEEL_ZENDESK_PORT ?? '4412';
  const mode = env.DALEEL_ZENDESK_MODE ?? 'native';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) throw new Error('Set DALEEL_ZENDESK_PORT to a valid TCP port.');
  const certPath = env.DALEEL_ZENDESK_TLS_CERT;
  const keyPath = env.DALEEL_ZENDESK_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both DALEEL_ZENDESK_TLS_CERT and DALEEL_ZENDESK_TLS_KEY.');
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Zendesk TLS certificate or key cannot be read.');
    }
  }

  const server = await listenZendeskWebhook({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    signingSecret: env.DALEEL_ZENDESK_SIGNING_SECRET,
    accountId: env.DALEEL_ZENDESK_ACCOUNT_ID,
    mode,
    host,
    port: Number(port),
    tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  const path = mode === 'trigger' ? ZENDESK_TICKET_CREATED_TRIGGER_PATH : ZENDESK_TICKET_CREATED_PATH;
  console.log(`Daleel Zendesk webhook listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${path}`);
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
