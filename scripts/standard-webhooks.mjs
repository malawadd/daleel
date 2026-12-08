import { readFile } from 'node:fs/promises';
import { STANDARD_WEBHOOKS_PATH, listenStandardWebhooks } from '../dist/connectors/standard-webhooks.js';

async function run(env) {
  const host = env.DALEEL_STANDARD_WEBHOOKS_HOST ?? '127.0.0.1';
  const port = env.DALEEL_STANDARD_WEBHOOKS_PORT ?? '4419';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) {
    throw new Error('Set DALEEL_STANDARD_WEBHOOKS_PORT to a valid TCP port.');
  }
  const certPath = env.DALEEL_STANDARD_WEBHOOKS_TLS_CERT;
  const keyPath = env.DALEEL_STANDARD_WEBHOOKS_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) {
    throw new Error('Set both DALEEL_STANDARD_WEBHOOKS_TLS_CERT and DALEEL_STANDARD_WEBHOOKS_TLS_KEY.');
  }
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Standard Webhooks TLS certificate or key cannot be read.');
    }
  }

  const server = await listenStandardWebhooks({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    signingSecret: env.DALEEL_STANDARD_WEBHOOKS_SIGNING_SECRET,
    source: {
      profile: env.DALEEL_STANDARD_WEBHOOKS_PROFILE,
      sourceId: env.DALEEL_STANDARD_WEBHOOKS_SOURCE_ID,
      eventType: env.DALEEL_STANDARD_WEBHOOKS_EVENT_TYPE,
      businessId: env.DALEEL_STANDARD_WEBHOOKS_BUSINESS_ID,
      modelVersion: env.DALEEL_STANDARD_WEBHOOKS_MODEL_VERSION,
    },
    host, port: Number(port), tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Daleel Standard Webhooks listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${STANDARD_WEBHOOKS_PATH}`);
  const stop = () => server.close((error) => { if (error) process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('Usage: node scripts/standard-webhooks.mjs\nConfigure the signing key, source profile and route token in the environment. See docs/standard-webhooks.md.');
} else {
  try {
    if (args.length) throw new Error('Use --help for Standard Webhooks launch instructions.');
    await run(process.env);
  } catch (error) {
    console.error(error.code === 'ERR_INVALID_URL' ? 'Set DALEEL_OPERATIONS_URL to a valid loopback HTTP origin.' : error.message);
    process.exitCode = 1;
  }
}
