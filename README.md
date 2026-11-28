# Stellar Policy Pay backend

Run the payment API, the GenLayer review worker, and the agent MCP server. An operator can fund several agent vaults. Each API key grants access to payments for one vault.

## Hosted Testnet

The [hosted workspace](https://stellar-policy-pay.vercel.app/workspace) proxies to the [Vercel API](https://stellar-policy-pay-api.vercel.app/healthz). Set your MCP client's base URL to `https://stellar-policy-pay.vercel.app`.

The [hosted verification record](docs/deployments/hosted-testnet.json) captures a wallet-signed vault setup, a 0.08 Testnet USDC deposit, a review that asked for evidence, a rejected request, and a [confirmed 0.01 USDC transfer](https://stellar.expert/explorer/testnet/tx/4656e117e325f5cf1c5bcc7669af477182f8707533ed225b8916b42eac254013). Repeating the settled request returned the original transfer hash.

For your own Vercel deployment, use Node.js 22 and the Other framework preset. Set the variables from `.env.example` for the production environment. Match `SPP_APP_ORIGIN` to the frontend's production URL and set the frontend's `BACKEND_URL` to the backend origin. Use a dedicated MongoDB database or collection that the deployment credential can write. Set `CRON_SECRET` to a random secret for the daily reconciliation trigger.

The API saves requests to MongoDB and wakes the private Vercel Queues consumer. The consumer retries while work is pending, including during GenLayer finality. Retries use the saved Stellar transaction and request ID. The local Node server uses the same worker and polls MongoDB directly.

## Local setup

Clone `contracts`, `backend`, and `frontend` into sibling directories. Use Node 22.20 or newer, MongoDB 8, Rust 1.91 or newer, and Stellar CLI 30 or newer. Run the contract build documented in `contracts/README.md`.

1. Create a dedicated Stellar Testnet executor funded with XLM. Upload `../contracts/target/wasm32v1-none/release/stellar_vault.wasm` with `stellar contract upload --network testnet --wasm <path> --source-account <testnet-executor>`. Save its WASM hash.
2. Copy `.env.example` to `.env`. Set `SPP_EXECUTOR_SECRET`, `SPP_TREASURY_WASM_HASH`, and `SPP_MONGODB_URI`. Generate and fund a dedicated GenLayer StudioNet operator and set `SPP_GENLAYER_PRIVATE_KEY`.
3. Run `npm ci`, then `node --env-file=.env scripts/deploy-governance.mjs`. Set `SPP_GENLAYER_CONTRACT` to the contract from the finalized deployment. Resume a deployment lookup with `--resume <transaction-hash>`.
4. Run `npm run build` and `npm start`. In `frontend`, run `npm ci` and `npm run dev` and open `http://localhost:3000`. Keep `BACKEND_URL` and `SPP_APP_ORIGIN` aligned with the example files.
5. Connect a Stellar Testnet wallet with XLM and a Circle Testnet USDC trustline. Create and fund a vault. Use eligible Testnet recipients with the correct trustline. On the vault page, issue an agent credential and save it privately.

The app uses [Circle Testnet USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses) and [GenLayer StudioNet](https://docs.genlayer.com/developers/networks). The executor is trusted to act on finalized GenLayer decisions. The Soroban contract independently enforces its configured spending authority. GenLayer receives the mandate and request text. Use synthetic or redacted context for reviews.

The [Testnet deployment record](docs/deployments/testnet.json) contains the independently confirmed Stellar WASM upload and StudioNet reviewer deployment.

The [live smoke-test record](docs/deployments/smoke-testnet.json) documents two funded vaults, an approved 0.01 USDC payment, and an out-of-policy request that was rejected. The run used the API handler, MCP client, live chain adapters, and process-local storage. A repeat of the approved request returned the original settlement, and the backup agent could not read it.

## REST and MCP

Use `POST /api/v1/payments` with the agent credential in `Authorization: Bearer <key>`. Submit `recipient`, `amount` as a decimal string, `service`, `purpose`, optional `evidence`, and `idempotencyKey`. Save the exact payload and key before sending. The response has the payment ID and its current status.

Use `evidence` for specifics such as a source URL or invoice reference that support the purchase's purpose. If review returns `needs_information`, submit a new request with the additional evidence and a fresh idempotency key.

Poll `GET /api/v1/payments/:id` for the decision and receipt, or fetch recent requests with `GET /api/v1/payments`. Repeat the original payload and key to recover a lost response. The owning wallet can inspect the review explanation in the dashboard.

Configure your MCP host to run `node /path/to/backend/dist/mcp/server.js` with these environment variables. Use a separate configuration and key for each agent.

| Variable | Value |
| --- | --- |
| `AGENTPAY_BASE_URL` | `http://localhost:3000` for the local frontend proxy |
| `AGENTPAY_API_KEY` | The opaque `spp_` credential for that vault |

The MCP server exposes `agentpay_request_payment`, `agentpay_payment_status`, and `agentpay_payment_history` over stdio.

## Verify a run

Create two agent vaults and issue a key for each. Configure the first for research purchases. Submit an in-scope request and check that it reaches `settled` with a GenLayer transaction reference and a Stellar transaction hash. Retry the same request and verify it returns the original ID. Try an out-of-scope purchase for the same amount and recipient, then check the second agent cannot read either request from the first vault.

For a settled request, the Stellar transaction must contain the vault payout event and one matching transfer from that vault emitted by the Circle USDC asset contract. The receipt and decision details are accessible from the owning wallet's dashboard.

To run the two-vault smoke test, set `SPP_OWNER_SECRET` to a dedicated Testnet key with at least 0.20 Testnet USDC and XLM, and `SPP_DEMO_RECIPIENT` to a Testnet G address with the USDC trustline. Run `node --env-file=.env scripts/smoke-testnet.mjs` after the build. This runs the existing API handler and MCP client with process-local state and the live chain adapters.

```sh
npm run typecheck
npm run test:coverage
npm run build
```

The payment worker and MCP client adapt code from AgentPay under the [MIT license](LICENSE).
