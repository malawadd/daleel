import { createOperationsIntakeClient, OperationsIntakeClientError } from '@malawadd/daleel';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

const jobId = z.string().regex(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/);
const status = z.enum(['queued', 'held', 'dispatching', 'delivered', 'uncertain', 'closed']);
const submission = z.strictObject({
  requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
    .describe('Stable ID assigned by the source application. Reuse it with identical content after a timeout.'),
  subject: z.string().min(1).max(160),
  payload: z.json().describe('Only the metadata approved for this supplier route.'),
});

function asToolResult(run) {
  return async (input, { signal }) => {
    try {
      const metadata = await run(input, { signal });
      return { content: [{ type: 'text', text: JSON.stringify(metadata) }], structuredContent: metadata };
    } catch (error) {
      const failure = error instanceof OperationsIntakeClientError
        ? { code: error.code, message: error.message, retryable: error.retryable }
        : { code: 'INTAKE_FAILED', message: 'Daleel intake could not complete the request.', retryable: false };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }] };
    }
  };
}

function createServer(intake) {
  const server = new McpServer({ name: 'daleel-operations-intake', version: '1.0.0' });
  server.registerTool('daleel_enqueue', {
    title: 'Queue supplier work',
    description: 'Store one job on the buyer’s configured Daleel route. A queued or held result records acceptance. Delivery requires a separate buyer-controlled release.',
    inputSchema: submission,
    outputSchema: z.object({ id: jobId, status, duplicate: z.boolean() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, asToolResult((job, options) => intake.enqueue(job, options)));

  server.registerTool('daleel_job_status', {
    title: 'Read supplier job status',
    description: 'Read status and the last update time for a job UUID on the configured Daleel route.',
    inputSchema: z.strictObject({ jobId }),
    outputSchema: z.object({ id: jobId, status, updatedAt: z.number().int() }),
    annotations: { readOnlyHint: true },
  }, asToolResult(({ jobId }, options) => intake.status(jobId, options)));

  server.registerTool('daleel_intake_contract', {
    title: 'Read approved intake fields',
    description: 'Read the configured route’s approved payload fields and byte limits before submitting work.',
    inputSchema: z.strictObject({}),
    outputSchema: z.object({
      contract: z.object({
        version: z.literal(1),
        fields: z.array(z.object({
          name: z.string(), type: z.enum(['string', 'number', 'boolean']),
          required: z.boolean(), maxBytes: z.number().int().positive().optional(),
        })),
      }).nullable(),
      contractDigest: z.string().nullable(),
      maxPayloadBytes: z.number().int().positive(),
      maxRequestBytes: z.number().int().positive(),
    }),
    annotations: { readOnlyHint: true },
  }, asToolResult((_input, options) => intake.contract(options)));
  return server;
}

try {
  const intake = createOperationsIntakeClient({
    origin: process.env.DALEEL_OPERATIONS_URL,
    intakeToken: process.env.DALEEL_INTAKE_TOKEN,
  });
  serveStdio(() => createServer(intake), {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 128 * 1024 }),
    onerror() { console.error('Daleel MCP transport could not read or write a message.'); },
  });
} catch {
  console.error('Set a trusted DALEEL_OPERATIONS_URL and a dedicated DALEEL_INTAKE_TOKEN.');
  process.exitCode = 1;
}
