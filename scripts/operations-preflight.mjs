import { parseArgs } from 'node:util';
import { preflightConcordiumSupplier } from '../dist/concordium.js';

try {
  const { values } = parseArgs({ options: {
    token: { type: 'string' }, network: { type: 'string' },
    'grpc-host': { type: 'string' }, 'grpc-port': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/operations-preflight.mjs --token TOKEN [--network mainnet|testnet] [--grpc-host HOST [--grpc-port PORT]]');
  } else {
    if (!values.token) throw new Error('Provide the numeric agent token ID with --token.');
    const host = values['grpc-host'];
    const port = values['grpc-port'] ?? '20000';
    if ((values['grpc-port'] && !host) || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
      throw new Error('Use --grpc-host with a valid --grpc-port.');
    }
    const report = await preflightConcordiumSupplier({
      tokenId: values.token,
      network: values.network,
      ...(host !== undefined && { endpoint: { host, port: Number(port) } }),
    });
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  console.error(`Supplier preflight failed. ${error.message}`);
  process.exitCode = 1;
}
