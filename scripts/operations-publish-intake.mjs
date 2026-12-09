import { rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const comparisonPath = (path) => windows ? path.toLowerCase() : path;
const maximumAttempts = 20;
const retryDelayMs = 100;

/** Publish the completed staged file with a single same-directory rename. */
export async function publishIntakeFile(staged, live, wait = delay) {
  const source = resolve(staged);
  const destination = resolve(live);
  if (comparisonPath(source) === comparisonPath(destination) ||
      comparisonPath(dirname(source)) !== comparisonPath(dirname(destination))) {
    throw new Error('Use two distinct file paths in the same directory.');
  }

  for (let attempt = 1; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      // Windows can refuse to replace a file while the poller has it open.
      const temporarySharingFailure = windows && (error.code === 'EPERM' || error.code === 'EBUSY');
      if (!temporarySharingFailure || attempt === maximumAttempts) throw error;
      await wait(retryDelayMs);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [staged, live, ...extra] = process.argv.slice(2);
  try {
    if (!staged || !live || extra.length) {
      throw new Error('Usage: node scripts/operations-publish-intake.mjs STAGED_FILE LIVE_FILE');
    }
    await publishIntakeFile(staged, live);
  } catch (error) {
    console.error(error.code ? `Could not publish the staged intake credential file (${error.code}).` : error.message);
    process.exitCode = 1;
  }
}
