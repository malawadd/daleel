# Run multiple sources for a buyer deployment

Run the buyer’s private Operations service first. From the same host, the source stack starts the configured webhook connectors as separate local processes. Each source keeps its own credential, port and upstream filter. The stack checks each credential against the expected route before opening a listener.

## Configure the listener set

1. Connect the buyer routes and assign a distinct intake bearer to each independent source. Use the [route preflight](operations-intake-client.md#check-a-connector-preset-before-going-live) to verify the target route and its declared fields.
2. Give each connector its own private env file, using the same settings as in its individual setup guide. Choose different ports for sources on the same host. Keep Operations on its private loopback address. Use public TLS at the reverse proxy or configure each exposed connector with its own TLS certificate.
3. Store the manifest beside the private env files. `envFile` paths resolve from the manifest directory. Relative certificate paths resolve from their connector’s env file.

```json
{
  "version": 1,
  "sources": [
    { "id": "helpdesk", "connector": "jira", "routeId": "support-triage", "envFile": "jira.env" },
    { "id": "case-review", "connector": "salesforce", "routeId": "service-cloud-intake", "envFile": "salesforce.env" }
  ]
}
```

From the source checkout, use a patched Node.js 24 runtime and start the stack.

```sh
npm run build
npm run operations:sources -- --manifest .daleel-private/sources.json --check
npm run operations:sources -- --manifest .daleel-private/sources.json
```

The manifest accepts `zendesk`, `intercom`, `dixa`, `jira`, `linear`, `salesforce`, and `standard-webhooks`. Use a distinct source ID for each entry. Port `0` chooses an available port for local testing. Use fixed ports for reverse-proxy configuration. Readiness prints the source IDs, listener URLs and bound route states. Connector signing secrets and intake credentials stay in their private env files. [Node dotenv format](https://nodejs.org/download/release/v24.22.1/docs/api/environment_variables.html)

`--check` reads each route binding and compares its payload fields with the connector’s preset without launching listeners or queueing jobs. It reports covered, unrestricted, partial, mismatched, or inactive routes. Review any unrestricted route against the buyer’s allowed metadata. Exit `2` means one or more bindings need attention. Exit `1` means a configuration or connectivity check could not run. Verify event signatures and filters with a vendor sandbox event before exposing the listener. [Preflight status details](operations-intake-client.md#check-a-connector-preset-before-going-live)

## Test delivery and restart

Expose only each configured webhook path to its upstream provider. Preserve the body and authentication headers and disable their logging at the reverse proxy. Send one sandbox event per source. Verify the expected route receives the projected metadata and uses the correct fallback when release pauses. Source delivery to each adapter and supplier delivery are separate pilot checks. [One-route pilot](pilot.md)

For Caddy, use the [example Caddyfile](../examples/deployment/Caddyfile) as a starting point. Set `DALEEL_SOURCE_SITE` to the webhook hostname and configure each `DALEEL_*_UPSTREAM` that differs from its local default. Use the host only for webhook ingress and retain the route blocks you deploy. The example forwards only the listed POST paths and leaves the private console, Operations API, and MCP adapter outside this listener. In a local Caddy 2.11.9 rehearsal, HTTPS HTTP/2 forwarding preserved the Jira raw UTF-8 body and Salesforce bearer. Both reached their separate routes and the proxy returned `404` for Operations and MCP paths. [Caddy request forwarding](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#rewrites)

The stack exits when any connector fails to start or stops. The remaining listeners close and finish accepted HTTP requests before exit. Configure your service manager to restart the stack after a transient failure. A planned pause, drain, or retirement remains controlled by Operations. A draining route can still acknowledge identical retries when its binding is present. Check the original job by source request ID after an interrupted acknowledgement. [Source status lookup](operations-intake-status.md)
