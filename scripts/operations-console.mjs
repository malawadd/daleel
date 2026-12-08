import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const host = '127.0.0.1';
const launcherPath = fileURLToPath(import.meta.url);
const builtLibrary = new URL('../dist/index.js', import.meta.url);
const builtConsole = new URL('../demo-ui/build/handler.js', import.meta.url);
const fixtureDirectory = fileURLToPath(new URL('../.daleel-private/operations', import.meta.url));
const workerArgument = '--internal-console-worker';
const startupTimeoutMs = 8_000;
const drainTimeoutMs = 5_000;

const help = `Usage: node scripts/operations-console.mjs [--ui-port PORT] [--directory PATH]

Starts the credential-free Daleel Operations fixture and serves the production console on loopback.
Build first with npm run operations:console:build.

  --ui-port PORT    Browser console port. Default 3000. Use 0 for an available port.
  --directory PATH  Fixture data directory. Default .daleel-private/operations.
  --help            Show this help.
`;

function validatePort(port) {
  if (!/^(0|[1-9]\d{0,4})$/.test(String(port)) || Number(port) > 65535) {
    throw new Error('The UI port must be an integer from 0 through 65535.');
  }
  return Number(port);
}

async function serveProductionConsole() {
  let handler;
  let expectedHost;
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 15_000 }, (request, response) => {
    if (!handler) return response.writeHead(503).end();
    const hosts = request.headersDistinct.host;
    if (hosts?.length !== 1 || hosts[0] !== expectedHost) return response.writeHead(403).end();
    handler(request, response);
  });
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => server.closeAllConnections(), drainTimeoutMs).unref();
    server.close(() => {
      clearTimeout(deadline);
      if (process.connected) process.disconnect();
    });
  };
  process.on('message', (message) => { if (message === 'close') close(); });
  process.once('disconnect', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);

  try {
    server.listen(validatePort(process.env.PORT), host);
    await once(server, 'listening');
    if (closing) return;
    const { port } = server.address();
    const consoleUrl = new URL(`http://${host}:${port}`);
    process.env.ORIGIN = consoleUrl.origin;
    expectedHost = consoleUrl.host;
    ({ handler } = await import(builtConsole));
    if (!closing && process.connected) process.send({ port });
  } catch (error) {
    process.exitCode = 1;
    if (process.connected) {
      const message = error?.code === 'EADDRINUSE'
        ? 'The UI port is already in use. Choose another with --ui-port.'
        : 'The production console could not start. Rebuild it with npm run operations:console:build.';
      await new Promise((resolve) => process.send({ error: message }, resolve));
    }
    close();
  }
}

function startWorker(operations, uiPort, signal) {
  const child = fork(launcherPath, [workerArgument], {
    env: {
      NODE_ENV: 'production',
      PORT: String(uiPort),
      DALEEL_OPERATIONS_URL: operations.origin,
      DALEEL_OPERATIONS_TOKEN: operations.operatorToken,
    },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const stopped = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  const deadline = AbortSignal.timeout(startupTimeoutMs);
  const ready = Promise.race([
    once(child, 'message', { signal: signal ? AbortSignal.any([signal, deadline]) : deadline }).then(([message]) => {
      if (typeof message.error === 'string') throw new Error(message.error);
      return `http://${host}:${validatePort(message.port)}`;
    }),
    stopped.then(() => { throw new Error('The production console stopped during startup.'); }),
  ]);
  const close = async () => {
    if (child.connected) child.send('close', () => {});
    const finished = await Promise.race([
      stopped.then(() => true),
      delay(drainTimeoutMs + 1000, false, { ref: false }),
    ]);
    if (!finished) {
      child.kill();
      await stopped;
    }
  };
  return { stopped, ready, close };
}

async function checkConsole(origin, expectedRoute, signal) {
  const deadline = AbortSignal.timeout(startupTimeoutMs);
  const response = await fetch(new URL('/api/operations', origin), {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The production console could not reach the local Operations fixture.');
  }
  const snapshot = await response.json();
  if (snapshot.mode !== 'fixture' || !snapshot.routes?.some(({ id }) => id === expectedRoute)) {
    throw new Error('The production console did not return its connected fixture route.');
  }
}

export async function startOperationsConsole({ uiPort = 3000, directory = fixtureDirectory, signal } = {}) {
  uiPort = validatePort(uiPort);
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('Choose a non-empty fixture data directory.');
  try {
    await Promise.all([access(builtLibrary), access(builtConsole)]);
  } catch {
    throw new Error('Build the library and production console first with npm run operations:console:build.');
  }
  const { startDaleelOperations } = await import('./operations.mjs');
  signal?.throwIfAborted();
  const operations = await startDaleelOperations({
    profile: 'fixture',
    directory,
    port: 0,
    supplierPort: 0,
    env: { DALEEL_OPERATIONS_TOKEN: randomBytes(32).toString('base64url') },
  });
  let worker;
  let shutdown;
  const close = () => shutdown ??= (async () => {
    try { await worker?.close(); }
    finally { await operations.close(); }
  })();
  try {
    signal?.throwIfAborted();
    worker = startWorker(operations, uiPort, signal);
    const origin = await worker.ready;
    await checkConsole(origin, operations.fixture.offer.policy.routeId, signal);
    return { origin, operationsOrigin: operations.origin, stopped: worker.stopped, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function run() {
  const { values } = parseArgs({ options: {
    'ui-port': { type: 'string' },
    directory: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(help);
    return;
  }
  const shutdown = new AbortController();
  const interrupt = () => shutdown.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let running;
  try {
    running = await startOperationsConsole({ uiPort: values['ui-port'], directory: values.directory, signal: shutdown.signal });
    if (shutdown.signal.aborted) return;
    console.log(`Daleel Operations is ready at ${running.origin}/operations`);
    await Promise.race([running.stopped, once(shutdown.signal, 'abort')]);
    if (!shutdown.signal.aborted) throw new Error('The production console stopped.');
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    await running?.close();
  }
}

if (import.meta.main) {
  try {
    if (process.send && process.argv[2] === workerArgument) await serveProductionConsole();
    else await run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
