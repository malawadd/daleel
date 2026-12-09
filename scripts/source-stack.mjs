import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { connectorIntakePresets, createOperationsIntakeClient, OperationsIntakeClientError } from '@malawadd/daleel';
import { hasExactKeys, isContextValue, isRecord } from '../dist/protocol.js';
import { compareIntakeProfile } from './intake-profile-check.mjs';

const connectorProfiles = { zendesk: 'zendesk', intercom: 'shared', dixa: 'dixa', jira: 'jira', linear: 'linear',
  salesforce: 'salesforce', 'standard-webhooks': 'standard' };
const intakeSettings = ['DALEEL_OPERATIONS_URL', 'DALEEL_INTAKE_TOKEN'];
const normalRuntime = /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR|NODE_EXTRA_CA_CERTS)$/i;
const childLifecycle = new URL('./source-stack-child.mjs', import.meta.url).href;
const readyDeadlineMs = 10_000;

class StackError extends Error {}

async function readConfig(path, label) {
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > 32 * 1024) throw new Error();
    return await readFile(path, 'utf8');
  } catch {
    throw new StackError(`Could not read the ${label} as a configuration file of at most 32 KiB.`);
  }
}

async function connectorSettings(manifest) {
  let data;
  try { data = JSON.parse(await readConfig(manifest, 'source manifest')); }
  catch (error) { throw error instanceof StackError ? error : new StackError('Invalid source manifest JSON.'); }
  if (!isRecord(data) || !hasExactKeys(data, ['version', 'sources']) || data.version !== 1 ||
      !Array.isArray(data.sources) || data.sources.length < 1 || data.sources.length > 32) {
    throw new StackError('Supply a version 1 manifest with 1 to 32 sources.');
  }
  const known = new Set();
  return Promise.all(data.sources.map(async (source) => {
    if (!isRecord(source) || !hasExactKeys(source, ['id', 'connector', 'routeId', 'envFile']) ||
        typeof source.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(source.id) || known.has(source.id) ||
        typeof source.connector !== 'string' || !Object.hasOwn(connectorProfiles, source.connector) || !isContextValue(source.routeId) ||
        typeof source.envFile !== 'string' || !source.envFile.trim()) {
      throw new StackError('Use a distinct lowercase source ID, a supported connector, its expected route ID, and its env file.');
    }
    known.add(source.id);
    const envPath = resolve(dirname(manifest), source.envFile);
    const dotenv = parseEnv(await readConfig(envPath, `environment for ${source.id}`));
    const prefix = `DALEEL_${source.connector.replaceAll('-', '_').toUpperCase()}_`;
    const env = Object.fromEntries(Object.entries(dotenv).filter(([name]) => name.startsWith(prefix) || intakeSettings.includes(name)));
    for (const file of [prefix + 'TLS_CERT', prefix + 'TLS_KEY']) {
      if (env[file]) env[file] = resolve(dirname(envPath), env[file]);
    }
    return { id: source.id, connector: source.connector, routeId: source.routeId, env };
  }));
}

async function readBinding(source, signal) {
  try {
    const client = createOperationsIntakeClient({ origin: source.env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
      intakeToken: source.env.DALEEL_INTAKE_TOKEN, timeoutMs: 5_000 });
    return await client.binding({ signal });
  } catch (error) {
    const code = error instanceof OperationsIntakeClientError ? error.code : 'INVALID_CONFIGURATION';
    throw new StackError(`Could not verify the route binding for ${source.id} (${code}).`);
  }
}

async function checkStack(manifest) {
  const sources = await connectorSettings(manifest);
  const reports = await Promise.all(sources.map(async (source) => {
    const { id, connector, routeId } = source;
    const profile = connectorProfiles[connector];
    const binding = await readBinding(source);
    return { id, connector, profile, ...compareIntakeProfile(routeId, connectorIntakePresets[profile].contract, binding) };
  }));
  console.log(JSON.stringify({ sources: reports }, null, 2));
  if (reports.some(({ status }) => status !== 'covered' && status !== 'unrestricted')) process.exitCode = 2;
}

function startConnector(source, signal) {
  const file = source.connector === 'standard-webhooks' ? 'standard-webhooks' : `${source.connector}-webhook`;
  const cli = fileURLToPath(new URL(`./${file}.mjs`, import.meta.url));
  const runtime = Object.fromEntries(Object.entries(process.env).filter(([key]) => normalRuntime.test(key)));
  const child = spawn(process.execPath, ['--import', childLifecycle, cli], {
    env: { ...runtime, ...source.env }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
  });
  const done = new Promise((resolveDone) => {
    child.on('error', () => { if (!child.pid) resolveDone(); });
    child.once('exit', resolveDone);
  });
  const ready = (async () => {
    const lines = createInterface({ input: child.stdout });
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(readyDeadlineMs)]);
      const [line] = await once(lines, 'line', { signal: deadline });
      const location = / listening at (https?:\/\/\S+)$/.exec(line)?.[1];
      if (!location) throw new Error();
      const url = new URL(location);
      if (url.username || url.password || url.search || url.hash || !url.pathname.startsWith('/webhooks/')) throw new Error();
      return { id: source.id, connector: source.connector, routeId: source.routeId, lifecycle: source.lifecycle,
        paused: source.paused, url: url.href };
    } catch {
      throw new StackError(`Connector ${source.id} did not report a ready listener.`);
    } finally { lines.close(); child.stdout.resume(); }
  })();
  return { child, done, ready, id: source.id };
}

async function stopConnector({ child, done }) {
  if (child.connected) child.disconnect();
  const deadline = new AbortController();
  try {
    const stopped = await Promise.race([done.then(() => true), delay(5000, false, { signal: deadline.signal })]);
    if (!stopped) {
      child.kill('SIGKILL');
      await done;
    }
  } finally { deadline.abort(); }
}

async function runStack(manifest) {
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const stopped = new Promise((resolveStopped) => stop.signal.addEventListener('abort', () => resolveStopped(null), { once: true }));
  const children = [];
  try {
    const sources = await connectorSettings(manifest);
    const verified = await Promise.all(sources.map(async (source) => {
      const { routeId, lifecycle, paused } = await readBinding(source, stop.signal);
      if (routeId !== source.routeId) throw new StackError(`Source ${source.id} is bound to a different route than its manifest.`);
      return { ...source, lifecycle, paused };
    }));
    if (stop.signal.aborted) return;
    for (const source of verified) {
      const listener = startConnector(source, stop.signal);
      // A later launch can fail before the readiness barrier is attached.
      void listener.ready.catch(() => {});
      children.push(listener);
    }
    const exited = Promise.race(children.map(({ done, id }) => done.then(() => { throw new StackError(`Connector ${id} exited.`); })));
    const ready = await Promise.race([Promise.all(children.map((entry) => entry.ready)), exited, stopped]);
    if (ready === null) return;
    console.log(JSON.stringify({ sources: ready }));
    await Promise.race([exited, stopped]);
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    shutdown();
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    await Promise.all(children.map(stopConnector));
  }
}

try {
  const { values: { manifest, help, check } } = parseArgs({ options: {
    manifest: { type: 'string' }, help: { type: 'boolean' }, check: { type: 'boolean' },
  } });
  if (help) console.log('Usage: node scripts/source-stack.mjs --manifest <source-manifest.json> [--check]');
  else if (!manifest) throw new StackError('Provide the source manifest path with --manifest.');
  else if (check) await checkStack(resolve(manifest));
  else await runStack(resolve(manifest));
} catch (error) {
  console.error(error instanceof StackError ? error.message : 'Source stack setup failed. Check the manifest and connector settings.');
  process.exitCode = 1;
}
