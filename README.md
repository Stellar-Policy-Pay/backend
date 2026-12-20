# Stellar Policy Pay Backend

Agents can already buy API access with stablecoins on Stellar. This backend lets you put a spending policy between an agent’s request and the Stellar signature that can move USDC. It runs the owner and agent APIs, the GenLayer review and Stellar settlement worker, and the stdio MCP server. The hosted API settles Circle USDC on Stellar Testnet. [Stellar x402 announcement](https://stellar.org/blog/foundation-news/x402-on-stellar) · [Why agent spending needs a policy](https://stellar-policy-pay.vercel.app/docs#why-policy)

[Developer docs](https://stellar-policy-pay.vercel.app/docs) · [Request explorer](https://stellar-policy-pay.vercel.app/scan) · [Wallet workspace](https://stellar-policy-pay.vercel.app/workspace) · [API health](https://stellar-policy-pay-api.vercel.app/healthz) · [Submission dossier](SUBMISSION.md) · [Contracts](https://github.com/Stellar-Policy-Pay/contracts) · [Frontend](https://github.com/Stellar-Policy-Pay/frontend)

## Changes made for Stellar Hacks: Full Orbit

The backend adds passkey owner sessions, fee sponsorship through a dedicated Stellar Testnet account, Circle CCTP transfer reconciliation, Telegram pairing and request commands, x402 merchant authorizations, a public explorer API, an MCP server, and an agent skill. The production deployment at [stellar-policy-pay.vercel.app](https://stellar-policy-pay.vercel.app) and [stellar-policy-pay-api.vercel.app](https://stellar-policy-pay-api.vercel.app/healthz) runs this build; Base Sepolia ↔ Stellar Testnet CCTP transfers, Telegram, passkey sponsorship, and the explorer are live-verified. See [SUBMISSION.md](SUBMISSION.md) for the complete dossier, transaction receipts, screenshots, and honest limitations.

| Interface | Behavior |
| --- | --- |
| `POST /api/auth/passkey/options`, `POST /api/auth/passkey/verify` | Start and verify one passkey ceremony. A sign-in can resume a pending account deployment. |
| `GET /api/owner/bridge/routes`, `GET /api/owner/agents/:vault/bridge-transfers` | Show route readiness and saved transfers for the owner. |
| `POST /api/owner/agents/:vault/bridge-transfers` and `POST .../:id/submit` | Prepare a deposit or withdrawal and attach a signed deposit's source hash. Withdrawals use the existing owner confirmation endpoint with a signed Soroban authorization entry. |
| `POST /api/v1/x402/authorizations`, `GET .../:id`, `POST .../:id/receipt` | Request policy review, retrieve a scoped x402 payload, and attach the settlement hash. |
| `GET /api/demo/x402/data` | Sample paid data endpoint for an x402 Stellar Testnet merchant. |
| `POST /api/telegram/webhook` | Authenticated Telegram updates for private pairing and status commands. |

Use `npm run test:coverage` to exercise the local checks. Configure the app settings from [the example environment](.env.example). Use separate Stellar signers for the baseline executor, the passkey sponsor, and the CCTP mint relayer. `SPP_VAULT_V2_WASM_HASH` identifies the compiled v2 vault artifact on the selected Testnet. Configure the passkey RP using the same `SPP_APP_ORIGIN` that users open in their browsers.

On Vercel, set the same high-entropy token in the frontend's `BACKEND_PROXY_TOKEN` and the backend's `SPP_FRONTEND_PROXY_TOKEN` to apply per-client limits to proxied workspace requests.

Destination relayers are available for Stellar Testnet, EVM testnets, Solana Devnet, Aptos Testnet, and Starknet Sepolia. `SPP_CCTP_EVM_RPC_URLS` maps Circle domains to EVM RPC URLs. Solana uses an existing Circle USDC token account and the configured Circle fee recipient. Aptos requires a funded Ed25519 relayer. Starknet requires its SDK, a funded Cairo 1 account, and a Sepolia RPC. Set `SPP_CCTP_STARKNET_MAX_FEE_FRI` to override the default cap of 1 STRK per mint. Sponsored Stellar actions and CCTP mints default to a 100 XLM fee cap; override them with `SPP_SPONSOR_FEE_LIMIT_STROOPS` and `SPP_CCTP_STELLAR_MINT_FEE_LIMIT_STROOPS`. [Example environment](.env.example)

The workspace can send deposits directly from EVM wallets. Solana, Aptos, and Starknet deposits use a prepared transaction handoff to the source wallet. In `SPP_CCTP_VERIFIED_DIRECTIONS`, list verified pairs as comma-separated `sourceDomain-destinationDomain` entries. Production enables both Base Sepolia (domain 6) to Stellar Testnet (domain 27) and the reverse 27-6 direction. The deposit was verified with a live 0.1 USDC transfer: Base burn `0x0ac068fb5e7273c7ba5fc13d35caf8f39597ac475feb00e4f83c6ad2c9344b82`, Circle standard attestation complete, and Stellar `mint_and_forward` `ef6b6a246a64613b3dc6364a2e29b2e4667dfd11b33133e7ea4fa0465ffe4dfe` in ledger 6272146. The reverse route was verified with a passkey-signed Stellar burn `e7cb8f512318b4cfe79397f9272bd3c1c1c712ebc85af21c93f2c4d2e7f82f66` in ledger 6274565 and Base Sepolia `receiveMessage` mint `0x727e8902cc46f9c2316a490d073ca4d30323381c512cc15eed99803399acd72e` at block 72373189. Every other route remains disabled until each is verified live. Circle Sandbox rejected both Stellar–Sui directions, so Sui remains disabled. [Circle domain list](https://developers.circle.com/cctp/concepts/supported-chains-and-domains)

For the Telegram bot, configure `SPP_TELEGRAM_BOT_USERNAME`, `SPP_TELEGRAM_WEBHOOK_SECRET`, and the GitHub dispatch settings on the Vercel backend. Configure GitHub Actions with the same database, username, and webhook secret. Add the BotFather token as the `SPP_TELEGRAM_BOT_TOKEN` Actions secret. Register Telegram's webhook at the backend's `/api/telegram/webhook` URL with the matching webhook secret. The receiver saves each private update by its Telegram ID before dispatching the workflow. The workflow replies to `/start`, `/vault`, and `/activity`, then exits when its work is done. A local worker can process replies when its environment includes the bot token. [Workflow configuration](.github/workflows/reconcile.yml)

Configure `SPP_X402_MERCHANT_RECIPIENT` and `SPP_X402_FACILITATOR_API_KEY` for the example merchant, and approve that recipient in the vault. The example agent reads `SPP_APP_ORIGIN` and `SPP_AGENT_API_KEY` and resumes a purchase from the same file.

```sh
node --env-file-if-exists=.env --import tsx examples/x402-agent.ts /tmp/stellar-policy-pay-purchase.json
```

### Request-triggered GitHub reconciliation

With `SPP_GITHUB_WAKE_TOKEN` set, saving a request that needs processing dispatches `reconcile.yml`. The workflow uses a token scoped to the backend repository with Actions write permission. `SPP_GITHUB_WAKE_REPOSITORY` and `SPP_GITHUB_WAKE_REF` select that workflow’s repository and ref. Vercel Queues also receive a wake in the hosted API. The job opens the same durable store and runs the same worker as the Vercel callback. The worker’s lease, saved signed transactions, and pending operation state coordinate simultaneous wakes and retries. The workflow also runs a scheduled recovery check.

Set the repository variables and secrets referenced by [the workflow](.github/workflows/reconcile.yml) to the same runtime database and Testnet configuration when activating it. The local dispatch tests use a fake GitHub transport.

- [Architecture and controls](#architecture-and-controls)
- [Credential scope and incident response](#credential-scope-and-incident-response)
- [REST and MCP](#rest-and-mcp)
- [Payment statuses and retries](#payment-statuses-and-retries)
- [Local setup](#local-setup)
- [Verify a transfer](#verify-a-transfer)
- [Changes since the previous commit](#changes-since-the-previous-commit)

## Architecture and controls

```mermaid
flowchart LR
    Wallet["Owner wallet"] -->|"SEP-53 sign-in and signed Soroban XDR"| Proxy["Next.js /api proxy"]
    Agent["Agent over REST or stdio MCP"] -->|"Vault-scoped bearer key"| Proxy
    Proxy --> API["Payment API"]
    API -->|"Save requests, sessions and operation journals"| DB[("MongoDB")]
    API -->|"Wake reconciliation"| Queue["Vercel Queues"]
    Queue --> Worker["Payment worker"]
    Worker <-->|"Read and persist work"| DB
    Worker <-->|"Register exact mandate and await verdict"| Review["GenLayer StudioNet"]
    API -->|"Prepare and check owner operations"| Stellar["Stellar RPC"]
    Worker -->|"Submit signed payout and inspect transaction"| Stellar
    Stellar --> Vault["Soroban vault and Circle USDC"]
```

| Component | Responsibility |
| --- | --- |
| Owner API | Issues a one-use SEP-53 challenge and establishes a wallet session. It prepares wallet operations and validates the signed transaction envelope before broadcasting. [Authentication](src/auth.ts) · [Owner operations](src/owner.ts) |
| Agent API | Scopes a bearer key to one vault, checks the on-chain policy, reserves budget for outstanding requests, and persists the request before triggering review. [HTTP routes](src/app.ts) · [Admission and idempotency](src/payments.ts) |
| Worker and MongoDB | Stores payment state and signed transactions before broadcast. A worker lease fences concurrent attempts. The hosted queue retries pending work, and a daily cron can wake reconciliation. The local Node server polls the same store directly. [Worker](src/worker.ts) · [Store](src/store.ts) · [Vercel configuration](vercel.json) |
| GenLayer reviewer | Evaluates the service, purpose, and evidence against the owner’s exact mandate. The worker checks the finalized verdict binds the request hash, mandate hash, and policy version. [StudioNet adapter](src/genlayer.ts) · [Contract source](https://github.com/Stellar-Policy-Pay/contracts/blob/main/genlayer/AgentMandate.py) |
| Stellar settlement | The executor signs the approved payout. The vault checks its current version, recipient, expiry, caps, and replay marker. The backend verifies both the vault event and a matching USDC transfer before reporting `settled`. [Stellar adapter](src/stellar.ts) · [Vault source](https://github.com/Stellar-Policy-Pay/contracts/blob/main/stellar-vault/src/lib.rs) |

The executor is the trust boundary for acting on GenLayer's verdict. The vault authorizes its configured executor and checks the on-chain policy independently. An agent key can submit requests and read that vault's payment history. The owner authorizes deposits, changes to spending authority, and withdrawals with the wallet. Mandate and purchase context are shared with StudioNet, so send only the information needed to evaluate a request. [Contract authorization](https://github.com/Stellar-Policy-Pay/contracts#architecture-and-authorization)

## Credential scope and incident response

| Authority | What it can do |
| --- | --- |
| Owner wallet | Sign vault creation, funding, withdrawal to the owner, changes to spending policy, and executor rotation. |
| Agent bearer key | Submit requests and read retained payment records for one vault. New requests go through rate limits, policy and budget admission checks, and review before the worker signs a payout. |
| Stellar executor key | Authorize payouts for every vault configured to trust that signer. Soroban enforces the on-chain spending policy. GenLayer verdict verification happens in the worker, so the executor key must stay in the server’s secret store. |
| StudioNet operator key | Register mandates and submit evaluations to the GenLayer reviewer. Store it separately from the Stellar executor key. |

**Exposed agent key.** In the workspace, issue a replacement for the affected vault. That immediately invalidates the old credential for API calls. Accepted requests survive key rotation. If you suspect an unauthorized request was accepted, sign a pause or revocation, verify that it took effect on Stellar, and reconcile any attached transaction hashes before taking further payment actions.

**Exposed executor key.** Pause or revoke every vault that trusts the signer, then confirm each change on Stellar. Check ledger transfers directly because a payout authorized by the executor can occur outside the API and be absent from its history. The owner can withdraw remaining USDC while the vault is stopped. Rotate the vaults to the replacement executor, update `SPP_EXECUTOR_SECRET`, and reconcile the current policy and spend on Stellar before resuming with a signed policy update. [Owner operations](src/owner.ts) · [Executor trust boundary](https://github.com/Stellar-Policy-Pay/contracts#what-soroban-enforces)

## REST and MCP

Create a vault in the workspace using a Stellar Testnet wallet. Fund it with Circle Testnet USDC, allowlist the intended recipient, and use **Issue or rotate key** to obtain the vault's `spp_` credential. Rotation invalidates the old key. Set `SPP_AGENT_API_KEY` in your agent's environment and `SPP_RECIPIENT` to an allowlisted address. A Stellar G-account recipient needs the Circle Testnet USDC trustline. [Wallet walkthrough](https://stellar-policy-pay.vercel.app/docs#quickstart)

### Submit and track a payment

Use Bash, `curl`, and `jq`. Choose a service, purpose, and evidence that match your vault's actual policy. Use one stable idempotency key per intended payment and save the JSON payload before submitting.

```sh
SPP_BASE_URL=https://stellar-policy-pay.vercel.app

jq -n --arg recipient "$SPP_RECIPIENT" '{
  recipient: $recipient,
  amount: "0.01",
  service: "Public filings data API",
  purpose: "Retrieve public company facts for the research project",
  evidence: "Public data source: https://www.sec.gov/search-filings/edgar-application-programming-interfaces",
  idempotencyKey: "company-facts-order-001"
}' > payment.json

curl --fail-with-body -sS "$SPP_BASE_URL/api/v1/payments" \
  -H "Authorization: Bearer $SPP_AGENT_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @payment.json
```

Copy `data.id` from the HTTP `202` response into `SPP_PAYMENT_ID` and poll with a delay between reads. Treat `status` as the source of truth for completion. `decision`, `genlayerHash`, and `transactionHash` appear as the worker records them.

```sh
curl --fail-with-body -sS "$SPP_BASE_URL/api/v1/payments/$SPP_PAYMENT_ID" \
  -H "Authorization: Bearer $SPP_AGENT_API_KEY"
```

| Method and route | Result |
| --- | --- |
| `POST /api/v1/payments` | `202` with the request ID and current state. Use a positive decimal string for `amount`, with up to seven fractional digits. |
| `GET /api/v1/payments/:id` | `200` with the request, verdict, and available transaction references. IDs use lowercase `0x`-prefixed 32-byte hex. |
| `GET /api/v1/payments` | `200` with retained requests for this vault, newest first. Pass `?limit=20` for a smaller result. The optional limit accepts 1–100. |
| `GET /api/v1/profile` | `200` with the vault identity, balance, policy summary, synchronization state, and spend totals. |
| `GET /api/v1/stats` | `200` with request counts by status, settled volume, success rate, and 30-day activity. |
| `POST /api/v1/payments/preflight` | Dry run that checks allowlisting, recipient readiness, budgets, and balance without creating a request. |
| `GET /api/config` | Public Stellar network, token contract, issuer, and executor address. |

Success responses use `{ "success": true, "data": ... }`. Errors use `{ "success": false, "error": { "code": "...", "message": "..." } }`. The owning wallet can read the reasoning in the workspace. [Request schema and error paths](src/payments.ts) · [Payment response fields](src/domain.ts)

### Connect an MCP client

In a clone of this repository, run `npm ci` and `npm run build`. Configure the MCP host to launch the built stdio server. Replace the example path and supply the vault key through your host's private environment configuration.

```json
{
  "mcpServers": {
    "stellar-policy-pay": {
      "command": "node",
      "args": ["/absolute/path/to/backend/dist/mcp/server.js"],
      "env": {
        "AGENTPAY_BASE_URL": "https://stellar-policy-pay.vercel.app",
        "AGENTPAY_API_KEY": "<vault key>"
      }
    }
  }
}
```

| MCP tool | Inputs and behavior |
| --- | --- |
| `agentpay_get_config` | Reads the public Testnet network and feature flags |
| `agentpay_get_vault` | Reads vault identity, balance, spend totals, and synchronization state |
| `agentpay_get_policy` | Reads the authoritative mandate, limits, expiry, and allowlist |
| `agentpay_list_recipients` | Lists allowlisted Stellar recipients |
| `agentpay_get_stats` | Reads aggregate request and settlement statistics |
| `agentpay_check_payment` | Dry-runs allowlisting, recipient readiness, budgets, and balance |
| `agentpay_request_payment` | Accepts the REST submission fields and returns the request ID |
| `agentpay_payment_status` | Accepts `{ "id": "0x..." }` and reads that request |
| `agentpay_payment_history` | Accepts `{ "limit": 20 }` for the latest requests, with a maximum of 100 results |
| `agentpay_explain_error` | Translates an error code into meaning and recovery steps |
| `agentpay_get_error_catalog` | Returns the complete documented error catalog |

The server also exposes resources for config, vault profile, policy, stats, individual payments, errors, and the registered schema, plus prompts for `pay_invoice`, `reconcile_payment`, `review_spending`, and `explain_failure`. Each MCP configuration uses a key for its own vault. The MCP process uses the same REST interface and amount and idempotency rules. Run `npm run mcp:verify` for the protocol-level registration test. [MCP tool definitions](mcp/tools.ts) · [Client setup](mcp/README.md) · [Agent skill](skills/stellar-policy-pay/SKILL.md)

## Payment statuses and retries

```mermaid
flowchart LR
    Q["queued"] --> E["evaluating"]
    E --> F["awaiting_finality"]
    F --> R["rejected"]
    F --> N["needs_information"]
    F --> A["approved"]
    A --> X["executing"]
    X --> S["settled"]
    X --> V["verification_failed"]
```

| API signal | What to do |
| --- | --- |
| `queued`, `evaluating`, `awaiting_finality`, or `approved` | Keep polling the existing ID. A GenLayer approval precedes Stellar settlement. |
| `executing` | Continue checking the same request. A recorded transaction hash can exist while confirmation is pending. |
| `settled` | Reconcile the original request with its verified Stellar transaction. |
| `needs_information` | Ask for the missing support, then submit the revised request with a fresh key. |
| `rejected` or `expired` | Review the mandate, expiry, and verdict before submitting a new purchase request. |
| `failed` or `verification_failed` | Inspect the returned transaction hash, if present, and resolve the receipt before submitting again. |
| HTTP `409` with `IDEMPOTENCY_CONFLICT` | Retrieve the original request or retry its saved payload. Use a different key for a different purchase. |
| Response lost or HTTP `503` | Retry the exact saved payload with the same key to recover the request ID. On HTTP `429`, honor `Retry-After`. |

The API gives a request up to one hour, bounded by the policy expiry. Identical retries use the same request ID and retained result. The Soroban vault records paid request IDs to prevent a second payout. [Status definitions](src/domain.ts) · [Contract replay check](https://github.com/Stellar-Policy-Pay/contracts/blob/main/stellar-vault/src/lib.rs)

## Local setup

Use Node.js 22.20 or newer, MongoDB 8, Rust 1.91 or newer, and Stellar CLI 30 or newer. Clone `contracts`, `backend`, and `frontend` into sibling directories. Build the vault and upload the WASM with a Stellar Testnet identity funded with XLM. [Vault build and upload](https://github.com/Stellar-Policy-Pay/contracts#build-and-test)

From this repository, copy `.env.example` to `.env` and fill in the server configuration. Use a dedicated StudioNet operator funded for GenLayer transactions.

| Variable | Purpose |
| --- | --- |
| `SPP_EXECUTOR_SECRET` | Dedicated Stellar Testnet signer for authorized agent payouts |
| `SPP_TREASURY_WASM_HASH` | Hash printed by the Stellar WASM upload |
| `SPP_MONGODB_URI` | MongoDB connection string |
| `SPP_MONGODB_DATABASE`, `SPP_MONGODB_COLLECTION` | Writable database and collection for this deployment |
| `SPP_APP_ORIGIN` | Browser origin for wallet authentication, defaulting to `http://localhost:3000` |
| `SPP_GENLAYER_PRIVATE_KEY` | The StudioNet operator's private key |
| `SPP_GENLAYER_CONTRACT` | Reviewer address returned by the deployment command |

```sh
cp .env.example .env
npm ci
# Fill .env with the executor, WASM hash, MongoDB URI, and StudioNet operator key.
node --env-file=.env scripts/deploy-governance.mjs
# Set SPP_GENLAYER_CONTRACT to the address printed after finalization.
npm run build
npm start
```

Check the direct local API before configuring the frontend or MCP server. `/healthz` checks process readiness. `/api/config` confirms which network, asset contract, and executor the backend is using.

```sh
SPP_BASE_URL=http://127.0.0.1:4000
curl -fsS "$SPP_BASE_URL/healthz" | jq -e '.success and .data.status == "ready"'
curl -fsS "$SPP_BASE_URL/api/config" |
  jq -e '.data | select(.network == "stellar:testnet") | {network, usdcContract, executor}'
```

Resume an interrupted reviewer deployment lookup with `node --env-file=.env scripts/deploy-governance.mjs --resume <transaction-hash>`. Keep the signers and MongoDB URI in server configuration. Start the frontend with `BACKEND_URL=http://127.0.0.1:4000` and keep its origin aligned with `SPP_APP_ORIGIN`. [Frontend setup](https://github.com/Stellar-Policy-Pay/frontend#run-locally) · [Example environment](.env.example)

### Deploy to Vercel

Use Node.js 22 and the Other framework preset for the API project. Set the backend variables for the production environment and use a MongoDB collection writable by its service account. Set a random `CRON_SECRET` for the daily recovery trigger. Set frontend `BACKEND_URL` to the API origin and backend `SPP_APP_ORIGIN` to the public frontend origin. Check `/healthz` on the API and `/api/config` through the frontend. [Hosted runtime](src/hosted.ts) · [Queue and cron configuration](vercel.json)

## Verify a transfer

The hosted run funded a vault with **0.08 Circle Testnet USDC**, settled **0.01 USDC** after GenLayer approval, and returned the same receipt on retry. It also recorded a rejection and a request for additional evidence. Horizon shows the successful transfer from the vault to the allowlisted recipient in ledger **5977074**. [Stellar transaction](https://stellar.expert/explorer/testnet/tx/4656e117e325f5cf1c5bcc7669af477182f8707533ed225b8916b42eac254013) · [Horizon operation](https://horizon-testnet.stellar.org/transactions/4656e117e325f5cf1c5bcc7669af477182f8707533ed225b8916b42eac254013/operations) · [Hosted record](docs/deployments/hosted-testnet.json) · [Contract deployments](docs/deployments/testnet.json)

For a receipt investigation, start with the API payment ID. Compare its Stellar hash with the successful vault event and the exact Circle USDC transfer. Then follow the GenLayer reference and check the finalized verdict against that request and its mandate. A successful Stellar operation establishes settlement. Review evidence comes from the separately verified StudioNet result. [Receipt verification](src/stellar-xdr.ts) · [Verdict binding](src/worker.ts)

For a separate two-vault integration run, set `SPP_OWNER_SECRET` to a dedicated Testnet owner with at least 0.20 Testnet USDC and test XLM, and `SPP_DEMO_RECIPIENT` to an eligible Testnet G account with the trustline. Run `node --env-file=.env scripts/smoke-testnet.mjs` after building. This uses the real chain adapters with process-local request storage. [Two-vault smoke record](docs/deployments/smoke-testnet.json)

```sh
npm run typecheck
npm run test:coverage
npm run build
```

## Full Orbit delivery notes

- **Submission dossier.** Complete live evidence, transaction links, screenshots, feature mapping, limitations, and run instructions are in [SUBMISSION.md](SUBMISSION.md).
- **Cross-chain agent payouts, explorer, and Telegram.** Added CCTP destination policy, one EVM address across CCTP EVM chains, 1Shot relayer execution, public explorer APIs, V3 policy support, and Telegram request commands. [`d5b8224`](https://github.com/Stellar-Policy-Pay/backend/commit/d5b8224)
- **Idempotency and V3 gating.** Accepted `Idempotency-Key` headers on agent spend endpoints, gated cross-chain destinations to V3 vaults, and reconciled legacy vault policy versions. [`238a38c`](https://github.com/Stellar-Policy-Pay/backend/commit/238a38c) · [`cdef001`](https://github.com/Stellar-Policy-Pay/backend/commit/cdef001)
- **Live production evidence.** Recorded the Base Sepolia CCTP Spotify payout, direct Stellar payout, failed no-trustline request, rejected Spotify attempt, and needs-information X Premium request. [`d3b2d6e`](https://github.com/Stellar-Policy-Pay/backend/commit/d3b2d6e)

The payment worker and MCP client adapt code from AgentPay. [MIT license and attribution](LICENSE)
