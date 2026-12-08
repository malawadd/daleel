# Integrate Daleel with an MCP host

## Queue work from a local MCP host

Install the example dependencies after building Daleel. Configure your MCP host to start `node` with the absolute path to `examples/customer-mcp/intake-server.mjs` as its sole argument. Set `DALEEL_OPERATIONS_URL` to the trusted private intake origin. Supply `DALEEL_INTAKE_TOKEN` from the host’s secret configuration. Each process uses one route-bound credential. [Run an MCP child process over stdio](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio)

| Tool | Use |
| --- | --- |
| `daleel_intake_contract` | Read the buyer’s declared payload fields, contract digest, and size limits. |
| `daleel_enqueue` | Store the approved metadata with a stable `requestId`. Save the returned job UUID. Retry with the same content if the acknowledgement is lost. |
| `daleel_job_status` | Check the accepted job with its returned UUID. A held job stays pending operator review. |
| `daleel_request_status` | Find the job by the original source request ID after a lost or timed-out intake acknowledgement. |

For example, the host can call `daleel_enqueue` with these arguments after checking the route’s intake contract.

```json
{
  "requestId": "support:ticket-5158",
  "subject": "Ticket 5158",
  "payload": { "ticketId": "5158", "eventType": "ticket.created" }
}
```

The host and any model it calls can see supplied tool arguments. Pass only the metadata the buyer has approved for that host and route. Keep review and release in the authenticated operator console. The MCP adapter uses the same route-bound interface as the [Operations intake client](../../docs/operations-intake-client.md).

`npm --prefix examples/customer-mcp run test:intake` launches the adapter as a real stdio child process and drives a separate synthetic Operations fixture. It checks acceptance, idempotency, the hold on transfer, and status after an explicit operator release. A local fixture is created and stopped by the test.

## Queue work from a hosted MCP client

The HTTP adapter serves the same tools from `POST /mcp`. Run it on the same buyer-controlled host as Operations and place a buyer-managed HTTPS reverse proxy in front. Set the following values in private process configuration and keep the Operations listener on loopback.

| Setting | Value |
| --- | --- |
| `DALEEL_OPERATIONS_URL` | Private Operations origin, such as `http://127.0.0.1:4410`. |
| `DALEEL_INTAKE_TOKEN` | Route-bound source credential known to the adapter only. |
| `DALEEL_MCP_GATEWAY_KEY` | A separate random API key for the MCP client, at least 32 URL-safe characters. |
| `DALEEL_MCP_PUBLIC_ORIGIN` | The exact HTTPS origin presented by the proxy. Omit it for loopback client development. |
| `DALEEL_MCP_PORT` | Local listener port, default `4415`. |

```sh
node --env-file=.daleel-private/mcp.env examples/customer-mcp/intake-http.mjs
```

Forward `/mcp` to `http://127.0.0.1:4415/mcp` without changing the public `Host` header. Forward `X-Daleel-MCP-Key` on each request. Keep it out of proxy logs. Configure the client with the HTTPS `/mcp` URL, this header name, and the gateway key. Give each client its own adapter and route credential where separate scopes are needed. The adapter rejects mismatched host or origin headers, missing keys, and oversized requests. It serves stateless MCP from the 2025 and 2026 protocol revisions. [MCP Streamable HTTP](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/http.md)

For an Ada sandbox, choose **API key** authentication and enter `X-Daleel-MCP-Key` as the header name. Start with the contract and status tools. Enable queue submission only after reviewing what the host may send. Local SDK clients have exercised tool discovery and intake through a reverse proxy. A live Ada connection requires a buyer’s instance and configuration. [Ada hosted MCP connections](https://docs.ada.cx/docs/automation/tools/mcp-tools/connect-a-server)

## Protect a direct supplier MCP tool call

This example uses the official v2 MCP TypeScript client and server. A buyer-owned MCP tool accepts a case ID and calls Daleel before reading the case body. The supplier receives the encrypted request over a loopback HTTP connection. After verifying current authority and decrypting the request, the supplier calls its existing private MCP tool. The buyer receives only a Daleel receipt or a hold reason. [MCP v2 client and server guide](https://ts.sdk.modelcontextprotocol.io/v2/)

Run from the Daleel repo root with Node.js 24.

```sh
npm ci
npm run build
npm --prefix examples/customer-mcp ci
npm --prefix examples/customer-mcp test
```

The example verifies three real MCP tool calls against synthetic authority history. The first delivers a fictional case. The second returns `held` with `REBIND_REQUIRED` and the supplier receives no new case. The third sends the same held request ID after the preapproved successor key is attached. Assertions check that only the two delivered requests load case data and reach the supplier MCP tool.

Follow `run.mjs` at the buyer tool’s `gate.dispatch` call to adapt the pattern to a project you maintain. Register each protected tool under its own reviewed route and action. Keep the supplier’s decrypted MCP invocation on its private side of the trust boundary and bind the supplier wrapper’s authorization to a fresh registry read, as shown in the [dispatch protocol](../../docs/protocol.md).

The fixture sends both MCP exchanges through the SDK’s documented in-process Streamable HTTP handler. The Daleel leg opens a real local socket and runs signed proof verification, JWE encryption and supplier-side rechecking. The fixture requires no Testnet keys or hosted MCP service. The optional MCP packages are installed only in this directory. [MCP in-process HTTP testing](https://ts.sdk.modelcontextprotocol.io/v2/testing)
