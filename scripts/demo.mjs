import { once } from 'node:events';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { listenBuyerHttp } from '@malawadd/daleel';
import { readJsonRequest, sendJson } from '../dist/http.js';
import { buyerAccessToken, createFixtureScenario, stages } from '../examples/demo/scenario.mjs';
import { loadTestnetScenario } from '../examples/demo/testnet-scenario.mjs';

const { values } = parseArgs({ options: {
  session: { type: 'string' }, port: { type: 'string', default: '4401' }, 'buyer-port': { type: 'string', default: '7357' },
} });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid demo port');
const scenario = values.session
  ? (await loadTestnetScenario(values.session, 'testnet-replay')).scenario
  : await createFixtureScenario();
const example = values.session ? undefined : await listenBuyerHttp({
  gate: scenario.httpExampleGate, accessToken: buyerAccessToken, port: Number(values['buyer-port']),
});
const buyerUrl = example && `http://127.0.0.1:${example.address().port}/v1/dispatch`;
let active = false;

const server = createServer({ requestTimeout: 20_000, headersTimeout: 5000 }, async (request, response) => {
  try {
    if (request.headers.origin) return sendJson(response, 403, { error: 'USE_THE_LOCAL_WEB_PROXY' });
    if (request.url === '/api/replay' && request.method === 'GET') return sendJson(response, 200, scenario.snapshot());
    if (!values.session && request.url === '/api/integration-config' && request.method === 'GET') {
      return sendJson(response, 200, scenario.exampleConfig(buyerUrl));
    }
    if (!values.session && request.url === '/api/chain' && request.method === 'POST') {
      const { tokenId, after, until } = await readJsonRequest(request, 4096);
      return sendJson(response, 200, await scenario.chain.read(tokenId, after, until));
    }
    if (request.url !== '/api/replay' || request.method !== 'POST') return sendJson(response, 404, { error: 'NOT_FOUND' });
    if (active) return sendJson(response, 409, { error: 'ACTION_IN_PROGRESS' });
    active = true;
    try {
      const { action } = await readJsonRequest(request, 1024);
      if (action === 'dispatch') return sendJson(response, 200, await scenario.dispatch());
      if (action === 'reset') return sendJson(response, 200, scenario.reset());
      if (action === 'advance') {
        const next = stages[stages.indexOf(scenario.snapshot().stage) + 1];
        if (!next) return sendJson(response, 409, { error: 'REPLAY_COMPLETE' });
        return sendJson(response, 200, scenario.move(next));
      }
      return sendJson(response, 400, { error: 'UNKNOWN_ACTION' });
    } finally {
      active = false;
    }
  } catch {
    return sendJson(response, 500, { error: 'DEMO_ACTION_FAILED' });
  }
});

server.listen(port, '127.0.0.1');
await once(server, 'listening');
console.log(`Daleel ${scenario.snapshot().mode} bridge listening on http://127.0.0.1:${server.address().port}`);
if (example) console.log(`Python example buyer listening on ${buyerUrl}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  server.close();
  example?.close();
  void scenario.close();
});
