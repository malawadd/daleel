import { readFile } from 'node:fs/promises';
import { JIRA_ISSUE_CREATED_PATH, listenJiraWebhook } from '../dist/connectors/jira.js';

async function run(env) {
  const host = env.DALEEL_JIRA_HOST ?? '127.0.0.1';
  const port = env.DALEEL_JIRA_PORT ?? '4417';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) throw new Error('Set DALEEL_JIRA_PORT to a valid TCP port.');
  const certPath = env.DALEEL_JIRA_TLS_CERT;
  const keyPath = env.DALEEL_JIRA_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both DALEEL_JIRA_TLS_CERT and DALEEL_JIRA_TLS_KEY.');
  let tls;
  if (certPath && keyPath) {
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch {
      throw new Error('The Jira TLS certificate or key cannot be read.');
    }
  }

  const server = await listenJiraWebhook({
    operationsUrl: env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: env.DALEEL_INTAKE_TOKEN,
    signingSecret: env.DALEEL_JIRA_SIGNING_SECRET,
    projectId: env.DALEEL_JIRA_PROJECT_ID,
    host, port: Number(port), tls,
  });
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Daleel Jira webhook listening at ${tls ? 'https' : 'http'}://${displayHost}:${server.address().port}${JIRA_ISSUE_CREATED_PATH}`);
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
