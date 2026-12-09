import { parseArgs } from 'node:util';
import { connectorIntakePresets, createOperationsIntakeClient, OperationsIntakeClientError } from '@malawadd/daleel';
import { compareIntakeProfile } from './intake-profile-check.mjs';

try {
  const { values: { help, profile, route } } = parseArgs({ options: {
    help: { type: 'boolean' }, profile: { type: 'string' }, route: { type: 'string' },
  } });
  if (help) {
    console.log(`Usage: node scripts/check-intake-profile.mjs --route <expected-route-id> --profile <${Object.keys(connectorIntakePresets).join('|')}>`);
  } else if (!profile || !Object.hasOwn(connectorIntakePresets, profile)) {
    console.error('Choose a connector preset using --profile. Run with --help to list presets.');
    process.exitCode = 1;
  } else if (!route || !/^[\x21-\x7e]{1,256}$/.test(route)) {
    console.error('Set --route to the route ID shown in the buyer’s operator console.');
    process.exitCode = 1;
  } else {
    const client = createOperationsIntakeClient({
      origin: process.env.DALEEL_OPERATIONS_URL ?? 'http://127.0.0.1:4410',
      intakeToken: process.env.DALEEL_INTAKE_TOKEN,
      timeoutMs: 5000,
    });
    const report = compareIntakeProfile(route, connectorIntakePresets[profile].contract, await client.binding());
    console.log(JSON.stringify({ profile, ...report }, null, 2));
    if (report.status !== 'covered' && report.status !== 'unrestricted') process.exitCode = 2;
  }
} catch (failure) {
  const code = failure instanceof OperationsIntakeClientError ? failure.code : 'INVALID_CONFIGURATION';
  console.error(`Could not check the route intake binding (${code}). Check the profile, Operations origin and version, service availability, and route intake credential.`);
  process.exitCode = 1;
}
