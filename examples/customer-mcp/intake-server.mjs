import { createOperationsIntakeClient } from '@malawadd/daleel';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createIntakeMcpServer } from './intake-tools.mjs';

try {
  const intake = createOperationsIntakeClient({
    origin: process.env.DALEEL_OPERATIONS_URL,
    intakeToken: process.env.DALEEL_INTAKE_TOKEN,
  });
  serveStdio(() => createIntakeMcpServer(intake), {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 128 * 1024 }),
    onerror() { console.error('Daleel MCP transport could not read or write a message.'); },
  });
} catch {
  console.error('Set a trusted DALEEL_OPERATIONS_URL and a dedicated DALEEL_INTAKE_TOKEN.');
  process.exitCode = 1;
}
