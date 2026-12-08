# Daleel demo console

The SvelteKit console shows two customers dispatching the same synthetic support job through their own Daleel gates. The bridge supplies the checkpoint, owner, runtime key, decisions, and supplier receipts. The console labels local fixtures and recorded Concordium Testnet checkpoints separately.

## Run locally

From the repository root, build Daleel and start its replay bridge.

```sh
npm ci
npm run build
npm run demo
```

In a second terminal, run the console and open the URL Vite prints.

```sh
cd demo-ui
npm ci
npm run dev
```

The console reads `http://127.0.0.1:4401` by default. Set the server-side `DALEEL_DEMO_URL` environment variable to a different loopback origin if you start the bridge on another port. For a session recorded during the team's live Testnet rehearsal, follow the [recording and replay instructions](../docs/testnet.md).

## Check and run the Node build

```sh
npm run check
npm run build
npm start
```

`npm start` binds the built console to `127.0.0.1:3000` by default. Open the address printed by the server so the browser and SvelteKit use the same origin. Set the adapter's `ORIGIN` explicitly if you access the console through a different hostname or a proxy. The console is a local demo for synthetic dispatches and a shared driver state. Customer deployments can use the separate [SDK and HTTP integrations](../README.md).
