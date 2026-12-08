import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createOperationsIntakeClient, OperationsIntakeClientError } from '@malawadd/daleel';

const usage = 'Usage: node examples/operations/intake-client.mjs (--job-file PATH | --job-id UUID) [--wait-seconds 1-300]';

async function readJob(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new Error('Could not read the job JSON file.'); }
}

async function run() {
  const { values } = parseArgs({ options: {
    'job-file': { type: 'string' },
    'job-id': { type: 'string' },
    'wait-seconds': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(usage); return; }
  const file = values['job-file'];
  let id = values['job-id'];
  const seconds = Number(values['wait-seconds'] ?? 60);
  if (Boolean(file) === Boolean(id) || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  if (id && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new OperationsIntakeClientError('INVALID_JOB_ID');
  }

  const client = createOperationsIntakeClient({
    origin: process.env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
    intakeToken: process.env.DALEEL_INTAKE_TOKEN,
  });
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let waiting;
  try {
    if (file) {
      const acknowledgment = await client.enqueue(await readJob(file), { signal: cancellation.signal });
      id = acknowledgment.id;
      console.log(`Daleel accepted job ${id}${acknowledgment.duplicate ? ' (already accepted)' : ''}.`);
    }
    waiting = AbortSignal.timeout(seconds * 1000);
    const signal = AbortSignal.any([cancellation.signal, waiting]);
    let previous;
    for (;;) {
      const { status, updatedAt } = await client.status(id, { signal });
      const reading = `${new Date(updatedAt).toISOString()} ${id} ${status}`;
      if (reading !== previous) console.log(reading);
      previous = reading;
      if (status === 'delivered' || status === 'closed') return;
      if (status === 'uncertain') {
        console.log(`Keep job ${id} for operator reconciliation.`);
        return;
      }
      await pause(2000, undefined, { signal });
    }
  } catch (error) {
    if (waiting?.aborted && !cancellation.signal.aborted) {
      console.log(`Polling ended. Check the existing job again with --job-id ${id}.`);
      return;
    }
    if (cancellation.signal.aborted) {
      if (id) console.log(`Polling stopped. Keep job ${id} for a later status check.`);
      else console.log('Submission stopped. Keep the same request ID and ticket content for any retry.');
      return;
    }
    if (error instanceof OperationsIntakeClientError) {
      console.error(`${error.code}. ${error.message}`);
      if (id) console.error(`Check the existing job again with --job-id ${id}.`);
      else if (error.retryable) console.error('Retry the same job file to preserve its request ID and ticket content.');
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof OperationsIntakeClientError ? `${error.code}. ${error.message}`
    : `The job file or command options could not be read. ${usage}`);
  process.exitCode = 1;
}
