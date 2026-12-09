import { copyFile, mkdir } from 'node:fs/promises';

const source = new URL('../../src/', import.meta.url);
const target = new URL('../convex-core/', import.meta.url);
const files = [
  'concordium.ts', 'concordium/abi.ts', 'concordium/requests.ts',
  'protocol.ts', 'protocol-shape.ts', 'receipts.ts', 'types.ts',
];

await mkdir(new URL('concordium/', target), { recursive: true });
await Promise.all(files.map((file) => copyFile(new URL(file, source), new URL(file, target))));
