import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOperationsIntakeClient } from '../dist/index.js';
import { MAX_JOB_BYTES } from '../dist/protocol.js';
import { MAX_OPERATIONS_INTAKE_REQUEST_BYTES } from '../dist/operations/intake-contract.js';
import { jobStatuses } from '../dist/operations/types.js';
import { startDaleelOperations } from '../scripts/operations.mjs';

const spec = JSON.parse(await readFile(new URL('../docs/operations-intake.openapi.json', import.meta.url), 'utf8'));
const enqueuePath = '/v1/operations/intake';
const statusPath = '/v1/operations/intake/status';
const contractPath = '/v1/operations/intake/contract';
const bindingPath = '/v1/operations/intake/binding';
const routeId = 'contracted-route';
const intakeToken = 'synthetic-openapi-contracted-route-bearer';
const uncontractedToken = 'synthetic-openapi-legacy-route-bearer';
const missingRouteToken = 'synthetic-openapi-unconfigured-route-bearer';
const ticket = { requestId: 'source:ticket-5158', subject: 'Ticket 5158', payload: { ticketId: '5158', eventType: 'ticket.created' } };

function dereference(value) {
  if (!value.$ref) return value;
  assert.match(value.$ref, /^#\/components\//);
  return value.$ref.slice(2).split('/').reduce((part, key) => part[key], spec);
}

// The contract uses closed, required response objects and allOf to specialize status codes.
function expectContract(operation, result, status, error) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  const response = dereference(operation.responses[status]);
  assert.match(result.headers.get('content-type'), /^application\/json\b/);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const raw = dereference(response.content['application/json'].schema);
  const schema = raw.oneOf?.map(dereference).find(({ required }) =>
    required.length === Object.keys(result.body).length && required.every((key) => Object.hasOwn(result.body, key))) ?? raw;
  const [base, refinement] = (schema.allOf ?? [schema]).map(dereference);
  assert.equal(base.additionalProperties, false);
  assert.deepEqual(Object.keys(result.body).sort(), [...base.required].sort());
  for (const [name, field] of Object.entries(base.properties)) {
    const rules = { ...dereference(field), ...refinement?.properties?.[name] };
    const value = result.body[name];
    if (rules.type === 'integer') assert(Number.isSafeInteger(value) && (rules.minimum === undefined || value >= rules.minimum));
    else if (typeof rules.type === 'string') assert.equal(typeof value, rules.type);
    if (rules.pattern && value !== null) assert.match(value, new RegExp(rules.pattern));
    if (rules.enum) assert(rules.enum.includes(value));
    if (Object.hasOwn(rules, 'const')) assert.equal(value, rules.const);
  }
  for (const [name, header] of Object.entries(response.headers ?? {})) {
    assert.equal(result.headers.get(name), dereference(header).schema.const);
  }
  if (error) assert.equal(result.body.error, error);
  return result.body;
}

test('the OpenAPI contract matches the real route-bound intake, status and contract endpoints', async () => {
  assert.match(spec.openapi, /^3\.1\./);
  assert.deepEqual(Object.keys(spec.paths).sort(), [enqueuePath, bindingPath, contractPath, statusPath]);
  assert.deepEqual(spec.security, [{ routeIntakeBearer: [] }]);
  assert.equal(spec.components.securitySchemes.routeIntakeBearer.scheme, 'bearer');
  assert.deepEqual([...spec.components.schemas.JobState.enum].sort(), [...jobStatuses].sort());
  const post = spec.paths[enqueuePath].post;
  const get = spec.paths[statusPath].get;
  const discovery = spec.paths[contractPath].get;
  const binding = spec.paths[bindingPath].get;
  const submission = dereference(post.requestBody.content['application/json'].schema);
  assert.deepEqual(submission.required, ['requestId', 'subject', 'payload']);
  assert.deepEqual(get.parameters.map(({ name, required }) => [name, required]), [['jobId', false], ['requestId', false]]);
  assert.match(post.requestBody.description, new RegExp(MAX_JOB_BYTES.toLocaleString('en-US')));
  const totalBodyBytes = MAX_OPERATIONS_INTAKE_REQUEST_BYTES;
  assert.match(post.requestBody.description, new RegExp(totalBodyBytes.toLocaleString('en-US')));

  const temp = resolve(tmpdir());
  const directory = await mkdtemp(join(temp, 'daleel-intake-openapi-'));
  let running;
  try {
    const intakeFile = join(directory, 'intake.json');
    await writeFile(intakeFile, JSON.stringify([
      { routeId, token: intakeToken }, { routeId: 'support-triage', token: uncontractedToken },
      { routeId: 'missing-route', token: missingRouteToken },
    ]), { mode: 0o600 });
    running = await startDaleelOperations({ directory, port: 0, env: { DALEEL_OPERATIONS_INTAKE_FILE: intakeFile } });

    async function request(path, { method = 'GET', token = intakeToken, raw, contentType = 'application/json' } = {}) {
      const response = await fetch(new URL(path, running.origin), {
        method, body: raw, signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${token}`, ...(raw !== undefined && { 'content-type': contentType }) },
      });
      return { status: response.status, headers: response.headers, body: await response.json() };
    }

    const submit = (data, token) => request(enqueuePath, { method: 'POST', raw: JSON.stringify(data), token });
    const status = (jobId, token) => request(`${statusPath}?${new URLSearchParams({ jobId })}`, { token });
    const act = async (data) => {
      const result = await request('/v1/operations/action', { method: 'POST', raw: JSON.stringify(data), token: running.operatorToken });
      assert.equal(result.status, 200, JSON.stringify(result.body));
    };
    const offer = running.fixture.offer;
    await act({
      type: 'connect', name: 'Narrow sandbox route', supplierToken: offer.supplierToken, policy: { ...offer.policy, routeId },
      intakeContract: { version: 1, fields: [
        { name: 'ticketId', type: 'string', required: true, maxBytes: 16 },
        { name: 'eventType', type: 'string', required: true },
      ] },
    });

    const contract = { version: 1, fields: [
      { name: 'eventType', type: 'string', required: true, maxBytes: 256 },
      { name: 'ticketId', type: 'string', required: true, maxBytes: 16 },
    ] };
    const limits = { maxPayloadBytes: MAX_JOB_BYTES, maxRequestBytes: totalBodyBytes };
    const contractDigest = `sha256:${createHash('sha256').update(JSON.stringify(contract), 'utf8').digest('hex')}`;
    const discovered = { contract, contractDigest, ...limits };
    const unrestricted = { contract: null, contractDigest: null, ...limits };
    assert.deepEqual(expectContract(discovery, await request(contractPath), 200), discovered);
    assert.deepEqual(expectContract(discovery, await request(contractPath, { token: uncontractedToken }), 200), unrestricted);
    expectContract(discovery, await request(contractPath, { token: missingRouteToken }), 404, 'ROUTE_NOT_FOUND');
    expectContract(discovery, await request(contractPath, { token: running.operatorToken }), 401, 'UNAUTHORIZED');
    expectContract(discovery, await request(`${contractPath}?routeId=support-triage`), 400, 'INVALID_QUERY');
    expectContract(discovery, await request(contractPath, { method: 'POST' }), 405, 'METHOD_NOT_ALLOWED');
    const client = createOperationsIntakeClient({ origin: running.origin, intakeToken });
    assert.deepEqual(await client.contract(), discovered);
    const bound = { routeId, lifecycle: 'active', paused: false, ...discovered };
    assert.deepEqual(expectContract(binding, await request(bindingPath), 200), bound);
    assert.deepEqual(await client.binding(), bound);
    expectContract(binding, await request(bindingPath, { token: running.operatorToken }), 401, 'UNAUTHORIZED');
    expectContract(binding, await request(bindingPath, { token: missingRouteToken }), 404, 'ROUTE_NOT_FOUND');
    expectContract(binding, await request(`${bindingPath}?routeId=support-triage`), 400, 'INVALID_QUERY');
    expectContract(binding, await request(bindingPath, { method: 'POST' }), 405, 'METHOD_NOT_ALLOWED');

    const fresh = expectContract(post, await submit(ticket), 201);
    const duplicate = expectContract(post, await submit({ ...ticket, subject: ` ${ticket.subject} `,
      payload: { eventType: 'ticket.created', ticketId: '5158' } }), 200);
    assert.equal(duplicate.id, fresh.id);
    assert.equal(expectContract(get, await status(fresh.id.toUpperCase()), 200).id, fresh.id);
    const lookup = await request(`${statusPath}?${new URLSearchParams({ requestId: ticket.requestId })}`);
    assert.deepEqual(expectContract(get, lookup, 200), { ...await client.status(fresh.id), requestId: ticket.requestId });
    expectContract(post, await submit({ ...ticket, subject: 'Different work' }), 409, 'REQUEST_CONFLICT');
    const outside = expectContract(post, await submit({ ...ticket, requestId: 'new-scope',
      payload: { ...ticket.payload, privateValue: 'synthetic private content' } }), 422, 'INTAKE_CONTRACT_MISMATCH');
    assert.doesNotMatch(JSON.stringify(outside), /synthetic private content|privateValue/);

    expectContract(post, await submit(ticket, running.operatorToken), 401, 'UNAUTHORIZED');
    expectContract(get, await status(fresh.id, running.operatorToken), 401, 'UNAUTHORIZED');
    expectContract(post, await submit(ticket, missingRouteToken), 404, 'ROUTE_NOT_FOUND');
    expectContract(get, await request(`${statusPath}?jobId=${fresh.id}&jobId=${fresh.id}`), 400, 'INVALID_QUERY');
    expectContract(post, await request(enqueuePath), 405, 'METHOD_NOT_ALLOWED');
    expectContract(get, await request(`${statusPath}?jobId=${fresh.id}`, { method: 'POST' }), 405, 'METHOD_NOT_ALLOWED');
    expectContract(post, await request(enqueuePath, { method: 'POST', raw: '{' }), 400, 'INVALID_JSON');
    expectContract(post, await submit({ ...ticket, routeId: 'different-route' }), 400, 'INVALID_ACTION');
    expectContract(post, await submit({ ...ticket, requestId: 'contains spaces' }), 400, 'INVALID_REQUEST_ID');
    expectContract(post, await submit({ ...ticket, subject: '   ' }), 400, 'INVALID_SUBJECT');
    expectContract(post, await request(enqueuePath, { method: 'POST', raw: '{}', contentType: 'text/plain' }), 415, 'JSON_REQUIRED');

    const boundary = 'é'.repeat((MAX_JOB_BYTES - 2) / 2);
    assert.equal(Buffer.byteLength(JSON.stringify(boundary)), MAX_JOB_BYTES);
    const foreign = expectContract(post, await submit({ ...ticket, payload: boundary }, uncontractedToken), 201);
    const missing = expectContract(get, await status(randomUUID()), 404, 'JOB_NOT_FOUND');
    assert.deepEqual(expectContract(get, await status(foreign.id), 404, 'JOB_NOT_FOUND'), missing);
    expectContract(post, await submit({ ...ticket, payload: `${boundary}x` }, uncontractedToken), 413, 'BODY_TOO_LARGE');
    expectContract(post, await request(enqueuePath, { method: 'POST', raw: `${' '.repeat(totalBodyBytes)}{}` }), 413, 'BODY_TOO_LARGE');

    await act({ type: 'drain-route', routeId, note: 'Pause new work during exit.' });
    expectContract(post, await submit({ ...ticket, requestId: 'new-on-drain' }), 410, 'ROUTE_DRAINING');
    assert.deepEqual(expectContract(discovery, await request(contractPath), 200), discovered);
    assert.equal(expectContract(binding, await request(bindingPath), 200).lifecycle, 'draining');
    await act({ type: 'resolve', jobId: fresh.id, resolution: 'closed', note: 'Buyer kept this ticket.' });
    await act({ type: 'retire-route', routeId, note: 'All work accounted for.' });
    expectContract(post, await submit({ ...ticket, requestId: 'new-after-retirement' }), 410, 'ROUTE_RETIRED');
    assert.deepEqual(expectContract(post, await submit(ticket), 200), { id: fresh.id, status: 'closed', duplicate: true });
    assert.equal(expectContract(get, await status(fresh.id), 200).status, 'closed');
    assert.deepEqual(await client.contract(), discovered);

    const database = new DatabaseSync(join(directory, 'operations.sqlite'));
    try { database.prepare("UPDATE ops_jobs SET subject = x'00' WHERE id = ?").run(fresh.id); }
    finally { database.close(); }
    expectContract(post, await submit(ticket), 500, 'OPERATIONS_UNAVAILABLE');
    assert.equal(expectContract(get, await status(fresh.id), 200).status, 'closed');
  } finally {
    try { await running?.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), temp);
      await rm(directory, { recursive: true, force: true });
    }
  }
});
