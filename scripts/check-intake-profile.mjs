import { parseArgs } from 'node:util';
import { connectorIntakePresets, createOperationsIntakeClient, OperationsIntakeClientError } from '@malawadd/daleel';

function differences(expected, actual) {
  const emitted = new Map(expected.fields.map((field) => [field.name, field]));
  const allowed = new Map(actual.fields.map((field) => [field.name, field]));
  const issues = [];
  for (const { name, type, maxBytes } of emitted.values()) {
    const target = allowed.get(name);
    if (!target) issues.push({ field: name, reason: 'missing_field' });
    else if (target.type !== type) issues.push({ field: name, reason: 'type_mismatch', preset: type, route: target.type });
    else if (type === 'string' && target.maxBytes < maxBytes) {
      issues.push({ field: name, reason: 'smaller_byte_limit', preset: maxBytes, route: target.maxBytes });
    }
  }
  for (const { name, required } of allowed.values()) {
    if (required && !emitted.get(name)?.required) issues.push({ field: name, reason: 'extra_required_field' });
  }
  return issues;
}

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
    const { routeId, lifecycle, paused, contract, contractDigest } = await client.binding();
    const issues = routeId === route && contract ? differences(connectorIntakePresets[profile].contract, contract) : [];
    let status = contract === null ? 'unrestricted' : issues.length ? 'partial' : 'covered';
    if (routeId !== route) status = 'route_mismatch';
    else if (lifecycle !== 'active') status = 'inactive';
    console.log(JSON.stringify({ profile, status, expectedRouteId: route, routeId, lifecycle, paused, contractDigest, issues }, null, 2));
    if (status !== 'covered' && status !== 'unrestricted') process.exitCode = 2;
  }
} catch (failure) {
  const code = failure instanceof OperationsIntakeClientError ? failure.code : 'INVALID_CONFIGURATION';
  console.error(`Could not check the route intake binding (${code}). Check the profile, Operations origin and version, service availability, and route intake credential.`);
  process.exitCode = 1;
}
