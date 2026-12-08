import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { TESTNET_CHAIN_ID } from '@malawadd/daleel';
import { isAccessToken, normalizeSupplierOrigin } from '../dist/protocol.js';

const { values } = parseArgs({ options: {
  name: { type: 'string' }, policy: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' },
} });

if (values.help) {
  console.log('node --env-file=.env scripts/operations-offer.mjs --name "Supplier" --policy approved-route.json --out offer.json');
  console.log('The offer contains the route-specific bearer token. Share the file through your approved private channel.');
} else {
  const supplierToken = process.env.DALEEL_SUPPLIER_TOKEN;
  const policyPath = values.policy ?? process.env.DALEEL_ROUTE_POLICY_FILE;
  if (!values.name?.trim() || values.name.length > 100 || !policyPath || !values.out || !isAccessToken(supplierToken)) {
    throw new Error('Provide the supplier name, policy file, output path and a valid DALEEL_SUPPLIER_TOKEN. Run with --help.');
  }
  const source = JSON.parse(await readFile(policyPath, 'utf8'));
  if (source.chainId !== TESTNET_CHAIN_ID) throw new Error('The supported supplier offer must use Concordium Testnet.');
  const { routeId, action, chainId, tokenId, expiresAt } = source;
  const origin = normalizeSupplierOrigin(source.origin);
  const { checkpoint: { height, hash, timeMs }, owner, keyHex } = source.enrollment;
  const policy = { routeId, action, origin, chainId, tokenId, enrollment: { checkpoint: { height, hash, timeMs }, owner, keyHex }, expiresAt };
  await writeFile(values.out, `${JSON.stringify({ name: values.name.trim(), policy, supplierToken }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log('Wrote the supplier offer. Share it privately with the buyer for this route.');
}
