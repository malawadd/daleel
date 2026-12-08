# Protect an MCP tool call with Daleel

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
