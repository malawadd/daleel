import { readFile } from 'node:fs/promises';
import { SALESFORCE_CASE_CREATED_PATH, listenSalesforceCaseWebhook } from '../dist/connectors/salesforce.js';

async function run(env) {
  const host = env.DALEEL_SALESFORCE_HOST ?? '127.0.0.1';
  const port = env.DALEEL_SALESFORCE_PORT ?? '4418';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) throw new Error('Set DALEEL_SALESFORCE_PORT to a valid TCP port.');
  const certPath = env.DALEEL_SALESFORCE_TLS_CERT;
  const keyPath = env.DALEEL_SALESFORCE_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both DALEEL_SALESFORCE_TLS_CERT and DALEEL_SALESFORCE_TLS_KEY.');
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Salesforce TLS certificate or key cannot be read.');
    }
  }

  const server = await listenSalesforceCaseWebhook({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    flowToken: env.DALEEL_SALESFORCE_FLOW_TOKEN,
    organizationId: env.DALEEL_SALESFORCE_ORG_ID,
    recordTypeId: env.DALEEL_SALESFORCE_RECORD_TYPE_ID,
    host, port: Number(port), tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Daleel Salesforce callout listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${SALESFORCE_CASE_CREATED_PATH}`);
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
