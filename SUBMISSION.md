# Stellar Policy Pay

**A spending policy for AI agents on Stellar: GenLayer decides whether a purchase fits the owner's mandate, Soroban enforces the money rules, and Circle CCTP delivers USDC to the recipient on Stellar or another supported chain.**

Stellar Hacks: Full Orbit submission · Solo builder: **TS-mfon** · MIT licensed (application, contracts, and frontend)

> **Live product:** [stellar-policy-pay.vercel.app](https://stellar-policy-pay.vercel.app) · **Request explorer:** [stellar-policy-pay.vercel.app/scan](https://stellar-policy-pay.vercel.app/scan) · **Docs:** [stellar-policy-pay.vercel.app/docs](https://stellar-policy-pay.vercel.app/docs) · **API health:** [stellar-policy-pay-api.vercel.app/healthz](https://stellar-policy-pay-api.vercel.app/healthz) · **Telegram bot:** [@stellarpolicypaybot](https://t.me/stellarpolicypaybot) · **GitHub org:** [github.com/Stellar-Policy-Pay](https://github.com/Stellar-Policy-Pay)

---

## 1. The problem: autonomy needs an authority model

AI agents can now choose tools, data, and services on their own. Paying for them is where autonomy gets dangerous.

- Give an agent a wallet private key and a hallucinated amount or a prompt-injected recipient becomes a signed transfer.
- Ask a human to approve every purchase and the agent is no longer autonomous.
- Replace judgment with a hard amount cap and the agent can still spend the owner's budget on the wrong thing at the same price.

Stellar already has the payment rails for agents: x402 lets an API charge a stablecoin per request, and Soroban lets a program define spending authority. What is missing is a layer that connects **the owner's intent**, **the agent's request**, and **an enforceable on-chain vault** without handing the agent the owner's key.

**Stellar Policy Pay** is that layer. The owner funds a Soroban vault, writes a natural-language mandate, sets hard numeric limits and allowlists, and issues the agent a scoped API key. The agent requests a payment. GenLayer evaluates the purpose against the mandate. If the verdict is a finalized approval that binds the exact request, the executor asks the vault to pay. The vault independently checks every rule before USDC moves. The owner keeps the wallet key, the pause switch, and the exit.

---

## 2. Who it is for

- **Teams deploying autonomous agents** that need to buy data, APIs, compute, or subscriptions without holding a treasury key.
- **API and data providers** who want to accept USDC from agents and verify that a payment came from an owner-authorized vault.
- **Operators** who need a durable audit trail: who asked, why, what the policy reviewer decided, what the chain did, and where the funds landed.
- **Hackathon judges and builders** evaluating whether an agent treasury can be both autonomous and accountable on Stellar.

The first use case is an agent buying services such as research data or subscriptions under an owner-defined monthly policy. The same primitive also covers **cross-chain treasury operations**: the owner authorizes a spend; the agent selects a destination chain and recipient; the vault burns USDC through Circle CCTP and a relayer mints it on the destination chain.

---

## 3. How it works

### 3.1 Components

| Component | Responsibility |
| --- | --- |
| **Soroban vault** (`contracts/stellar-vault`) | Owner-controlled USDC vault with per-payment, daily, weekly, and lifetime caps; Stellar and cross-chain recipient allowlists; expiry; policy versioning; pause/revoke; executor rotation; replay markers; CCTP `bridge_withdraw`; x402 `__check_auth`. |
| **GenLayer `AgentMandate`** (`contracts/genlayer/AgentMandate.py`) | Versioned natural-language policy reviewer. Returns structured `approved`, `rejected`, or `needs_information` decisions bound to the request hash, mandate hash, and policy version. |
| **Backend / API** (`backend/`) | Vercel serverless Node/TypeScript API. Durable MongoDB ledger with atomic compare-and-swap, leases, reservations, and idempotency. Signed, bound agent keys. Async request admission and polling. GenLayer review and Stellar settlement worker. Circle CCTP reconciliation. Telegram webhook. |
| **Reconciliation worker** (`backend/.github/workflows/reconcile.yml`) | Scheduled and request-triggered GitHub Actions worker that uses the same durable store and leases as Vercel Queues. Persists signed transactions before broadcast and reconciles finality. |
| **Frontend / workspace** (`frontend/`) | Next.js app. Wallet sign-in, passkey smart account, vault creation and funding, policy editor, API key issuance and rotation, request history, statistics, CCTP deposit/withdraw panel, Telegram pairing, public `/scan` explorer, and `/docs`. |
| **Agent interfaces** | REST API, 16-tool stdio **MCP server**, and a progressive-disclosure **agent skill** (`backend/skills/stellar-policy-pay/`). |
| **Telegram bot** (`@stellarpolicypaybot`) | Private chat pairing plus `/request`, `/status`, `/requests`, `/balance`, `/vault`, `/policy`, `/history`, `/stats`, `/activity`, and `/help`. Requests are watched and status changes are pushed back to the chat. |
| **x402 merchant** | Demo paid endpoint `GET /api/demo/x402/data` issuing an x402 v2 `402` challenge settled in Circle Testnet USDC, with fee sponsorship advertised in the challenge. |

> **One audited vault class, one isolated vault per agent.** Every agent gets its own vault instance deployed from the same V3 WASM hash (`2e3dc722e5d11027d438b392fb77666cd769dd0623008da19da5bcac1920c109`). This is deliberately **not** one shared contract holding every owner's funds: a bug or policy mistake in one agent's vault cannot drain another's. There is also no AMM, orderbook, swap venue, or prediction market in this repository; we do not claim one.

### 3.2 Architecture

```mermaid
flowchart LR
    Owner["Owner wallet / passkey"] -->|"SEP-53 sign-in + signed Soroban XDR"| Web["Next.js app and /api proxy"]
    Agent["Agent over REST or MCP"] -->|"Vault-scoped signed API key"| Web
    Telegram["Telegram bot"] -->|"Authenticated webhook"| API["Vercel API"]
    Web -->|"Owner session, agent bearer key"| API
    API -->|"Atomic requests, keys, leases"| DB[("MongoDB Atlas")]
    API -->|"Wake work"| Worker["Vercel Queues + GitHub Actions reconciler"]
    Worker <-->|"Leases and signed transaction journal"| DB
    Worker <-->|"Register mandate, evaluate, finalize"| GenLayer["GenLayer StudioNet AgentMandate"]
    Worker -->|"Submit approved payout or CCTP burn"| Stellar["Stellar Testnet RPC"]
    Stellar --> Vault["Soroban vault"]
    Vault -->|"Circle USDC"| Recipient["Allowlisted Stellar recipient"]
    Vault -->|"CCTP burn (domain 27)"| Relayer["1Shot relayer / destination relayer"]
    Relayer -->|"CCTP mint"| EVM["Allowlisted EVM recipient (e.g. Base Sepolia)"]
```

### 3.3 The request lifecycle

```mermaid
flowchart LR
    Q["queued"] --> E["evaluating"]
    E --> F["awaiting_finality"]
    F --> R["rejected"]
    F --> N["needs_information"]
    F --> A["approved"]
    A --> X["executing"]
    X --> B["bridging (CCTP)"]
    X --> S["settled"]
    B --> S
    X --> V["verification_failed"]
```

1. **Owner defines authority.** The owner connects a wallet (or creates a passkey smart account), creates a vault, sets per-payment / daily / weekly / lifetime caps, an expiry, a written mandate, Stellar recipients, and optional cross-chain destinations. The owner funds the vault with Circle Testnet USDC and issues a vault-scoped API key.
2. **Agent requests a payment.** The agent calls `POST /api/v1/spend` (or `/api/v1/payments`, the MCP tool, or Telegram `/request`) with recipient, decimal amount, service, purpose, optional evidence, optional `destination_chain`, and an idempotency key. Admission validates the signed key binding, policy version, token precision, recipient format, allowlist, budgets, and available funds.
3. **Duplicate protection is key-based.** The request ID is derived from the network, vault, policy version, key digest, and idempotency-key digest. Repeating the exact same request returns the existing record without creating another payment. Reusing the key with different payment details, destination, or evidence returns `409 IDEMPOTENCY_CONFLICT`. This is intentional key-based idempotency, not a blanket block on every same-recipient/same-amount payment.
4. **Admission is asynchronous.** A new submission returns `202 Accepted` with the request ID, a polling URL, and `Retry-After: 10`. A finalized replay can return `200`.
5. **GenLayer evaluates intent.** The worker registers the exact mandate hash and submits the request. GenLayer returns `approved`, `rejected`, or `needs_information`. The worker requires a finalized verdict that binds the request hash, mandate hash, policy version, vault, and agent.
6. **Soroban enforces the money rules.** Only after a matching finalized approval does the executor sign a vault call. The vault checks the executor identity, active policy and version, recipient allowlist, destination allowlist, expiry, pause state, replay marker, token balance, per-payment cap, UTC daily cap, UTC weekly budget, and lifetime budget.
7. **Settlement is verified.** For a Stellar payment, the backend checks the successful vault event and exactly one matching Circle USDC transfer before reporting `settled`. For a cross-chain payment, the vault burns through Circle CCTP, the relayer mints on the destination chain, and the explorer exposes both source and destination receipts.

### 3.4 What Soroban enforces (invariants)

- The caller is the vault's configured executor; owner operations require the owner's authorization.
- The policy is active, unexpired, and matches the expected version.
- The recipient is in the Stellar allowlist, or the `(chain, address)` pair is in the cross-chain destination allowlist.
- Per-payment ≤ daily budget ≤ weekly budget ≤ lifetime budget (validated on configuration).
- Spend accumulates in UTC day buckets (`floor(timestamp / 86400)`) and UTC Unix-week buckets (`floor(timestamp / 604800)`); policy updates preserve accrued spend.
- A request ID is marked paid in the same transaction as the transfer. A failed transfer reverts the charge and replay marker together. Archived replay markers are restored before access.
- A vault cannot pay itself as recipient.
- x402 `__check_auth` validates one exact USDC transfer using the executor signature and the same recipient and budget checks as `pay`.
- `bridge_withdraw` checks owner authorization, allows exactly one Circle burn, and records a unique withdrawal ID. CCTP uses six decimals; seven-decimal Stellar dust stays in the vault.
- Pausing or revoking advances the policy version, so unpausing alone cannot revive old agent configuration.

### 3.5 What GenLayer decides (and what it does not)

GenLayer answers the semantic question a numeric cap cannot: **does this service, purpose, and evidence fit what the owner actually authorized?** It returns a structured verdict with reasoning. It does **not** hold funds, sign Stellar transactions, or move USDC. The worker will not act on a pending, malformed, mismatched, or unfinalized verdict, and the Soroban vault re-checks the financial rules independently.

Evidence from the live run:

- A Spotify request whose purpose said "for today" was **rejected** because the mandate restricts Spotify Premium to the 16th of each month.
- The corrected December 16 billing-cycle retry was **approved** and settled.
- An X Premium request was returned as **needs_information** because the evidence did not link the transfer to X Premium billing or routing; no funds moved.

---

## 4. What shipped for Stellar Hacks: Full Orbit

### 4.1 Feature map

| Capability | Status | Where |
| --- | --- | --- |
| Owner-controlled Soroban USDC vault with per-payment, daily, weekly, lifetime caps, expiry, allowlists, pause/revoke, executor rotation, replay markers | **Live** | `contracts/stellar-vault` |
| GenLayer natural-language mandate review with finalized-verdict binding | **Live** | `contracts/genlayer/AgentMandate.py`, `backend/src/genlayer.ts` |
| Vault-scoped, signed, expiring agent API keys bound to agent, treasury, policy version, settlement chain, and token | **Live** | `backend/src/payments.ts` |
| Idempotent request admission, 409 conflict on changed payload, rate limits (60/min/key, 180/min/agent), `429` + `Retry-After` | **Live** | `backend/src/payments.ts`, `backend/src/app.ts` |
| Async `202` admission with polling URL and `Retry-After: 10` | **Live** | `backend/src/app.ts` |
| Cross-chain CCTP payouts to an EVM address, with `destination_chain` selection | **Live for Base Sepolia** | `backend/src/bridge/`, `contracts/stellar-vault` |
| CCTP deposits into a Stellar vault and withdrawals from it | **Live for Base Sepolia ↔ Stellar Testnet** | workspace, backend |
| 1Shot relayer integration for destination execution | **Live for Base Sepolia** | `backend/src/bridge/`, `backend/src/stellar.ts` |
| Public request explorer (`/scan`) with request-ID search, verdict, paid/not-paid, route, source/destination links, bridge state | **Live** | `frontend/src/components/explorer.tsx`, `backend/src/app.ts` |
| Workspace tabs: Funding & access, Policy, Request history, Statistics | **Live** | `frontend/src/components/` |
| Passkey smart account (no seed phrase) + sponsored Stellar fees | **Live** | `backend/src/passkeys.ts`, `backend/src/stellar-sponsor.ts`, `frontend/src/lib/passkey-*` |
| Telegram bot pairing and request/status/monitoring commands | **Live** | `backend/src/telegram.ts`, `frontend/src/components/telegram-link.tsx` |
| x402 paid demo endpoint with Stellar USDC challenge | **402 challenge live-verified; settlement covered by tests** | `backend/src/x402-merchant.ts`, `backend/src/x402.ts` |
| REST API + stdio MCP server (16 tools, 8 resources, 1 template, 4 prompts) + skill package | **Live / verified** | `backend/mcp/`, `backend/skills/` |
| Vercel production frontend and API, CORS, env separation, secret scanning | **Live** | Vercel, GitHub Actions |
| CI on every push and PR (contracts, backend, frontend) | **Green** | `.github/workflows/checks.yml` in each repo |
| AMM, orderbook, swap, prediction market, option venue, collateralized stablecoin | **Not built** | — |
| MPP, EURC, USDT0 settlement | **Not built** (x402 demo settles USDC only) | — |
| Price guard, CLI checkout, yield router, ML-DSA quantum-safe account, confidential token wallet, fleet upgrade, muxed deposit addresses, pay-per-token streaming | **Not built** | — |

### 4.2 Full Orbit inspiration-list picks

From the hackathon's suggested build list, this project implements:

- ✅ **Deposit from any chain** — Circle CCTP moves USDC from a supported external chain into a Stellar vault (Base Sepolia → Stellar Testnet verified live).
- ✅ **No seed phrase, no fees** — passkey smart account with WebAuthn and a Stellar fee sponsor.
- ✅ **Agent wallet with real limits** — a vault that lets an agent pay over x402 or the request API only within daily/weekly/lifetime budgets and only to approved recipients.
- ✅ **Agent payments dashboard** — public `/scan` explorer indexing policy requests, GenLayer verdicts, x402 authorizations, and CCTP transfers.
- ✅ **Cross-chain treasury agent** — an agent requests USDC to a supported CCTP chain under a spending policy a human sets; the vault executes the CCTP burn and the relayer mints on the destination.
- ✅ **Paid API** — a demo endpoint behind x402 settled in USDC on Stellar.

Intentionally **not** claimed: price guard, Stellar Registry verified-source badge, CLI plugin, tokenized-asset yield, quantum-safe account, confidential tokens, fleet upgrades, muxed deposit addresses, and MPP streaming micropayments.

---

## 5. Try it as a judge

The live app requires no deployment protection and no login to inspect public evidence.

### 5.1 Fastest path (no wallet, no setup)

1. Open **[stellar-policy-pay.vercel.app/scan](https://stellar-policy-pay.vercel.app/scan)**. The glossy cards list real requests, including settled, rejected, needs-information, and failed outcomes.
2. Open the settled **Spotify 0.01 USDC** request: **[open in explorer](https://stellar-policy-pay.vercel.app/scan?request=0xe0e3def41a3a84975cc1cfb7b7fe8fd6619427e79cd006dbbc33ab18cef827fd)**. Inspect the GenLayer verdict, the Stellar source transaction, and the Base Sepolia destination transaction.
3. Open a **rejected** request to see the mandate mismatch: **[Spotify first attempt](https://stellar-policy-pay.vercel.app/scan?request=0x215685640a8d5bd91af47c1a4f58f270420c7002a6bb0f0f3863a158851cb89b)**.
4. Open a **needs_information** request to see why no funds moved: **[X Premium](https://stellar-policy-pay.vercel.app/scan?request=0xf91fcee0de8a55a31b26d5e29a530d42c6868fe2348cd52c3170ac7d0ff8b4f8)**.
5. Check the live API: `curl -sS https://stellar-policy-pay-api.vercel.app/healthz` returns `{"success":true,"data":{"status":"ready"}}`.
6. Check the x402 challenge: `curl -sS -D - https://stellar-policy-pay-api.vercel.app/api/demo/x402/data` returns `402` with a `PAYMENT-REQUIRED` header for 0.10 USDC on `stellar:testnet` with `areFeesSponsored: true`.
7. Open the Telegram bot: **[t.me/stellarpolicypaybot](https://t.me/stellarpolicypaybot)**. Send `/help` to see the command menu; send `/start` in a private chat to pair with a vault.

### 5.2 Owner walkthrough (with a Stellar Testnet wallet or passkey)

1. Open **[stellar-policy-pay.vercel.app/workspace](https://stellar-policy-pay.vercel.app/workspace)** and sign in with a Stellar Testnet wallet (SEP-53 challenge) or create a passkey smart account.
2. Create a vault: set a name, mandate, per-payment, daily, weekly, and lifetime caps, expiry, Stellar recipients, and cross-chain destinations. New vaults use the V3 WASM.
3. Fund the vault with Circle Testnet USDC. The **Funding & access** tab shows deposits, withdrawals, CCTP routes, and API keys.
4. Issue an agent API key. It is shown once. Rotating it invalidates the previous key.
5. Use the **Policy** tab to edit and sign policy updates; the new on-chain version is adopted immediately after confirmation.
6. Watch the **Request history** and **Statistics** tabs for live requests, verdicts, spend, and receipts.
7. Optionally link Telegram from the workspace to pair a private chat and use `/request`, `/status`, `/requests`, `/balance`, `/vault`, `/policy`, `/history`, `/stats`, and `/activity`.

### 5.3 Agent walkthrough (REST or MCP)

```sh
# Export only the vault-scoped key in your own shell; never commit it.
export SPP_BASE_URL=https://stellar-policy-pay-api.vercel.app
export SPP_AGENT_API_KEY='<vault-scoped spp_ key>'
export SPP_RECIPIENT='<allowlisted Stellar G-address or 0x EVM address>'

# Submit a request (cross-chain example: omit destination_chain for Stellar).
curl -sS -X POST "$SPP_BASE_URL/api/v1/spend" \
  -H "Authorization: Bearer $SPP_AGENT_API_KEY" \
  -H "Idempotency-Key: judge-demo-001" \
  -H "Content-Type: application/json" \
  -d "$(jq -n --arg r "$SPP_RECIPIENT" '{
    recipient: $r,
    amount: "0.01",
    service: "Research data API",
    purpose: "Retrieve public company facts for the research project",
    category: "data",
    evidence: "Public API documentation URL",
    destination_chain: "base-sepolia"
  }')"
```

The response is `202` with `data.id`, `data.status`, and a polling URL. Poll `GET /api/v1/payments/<id>` until a terminal state. A settled request returns the Stellar source hash and, for CCTP, the destination hash.

---

## 6. Verified on-chain evidence

All transactions below were re-checked live against Stellar Horizon and Base Sepolia Blockscout on **2026-12-20**.

### 6.1 Deployed contracts and artifacts

| Contract / artifact | Network | Identifier | Evidence |
| --- | --- | --- | --- |
| **V3 vault WASM** (current) | Stellar Testnet | `2e3dc722e5d11027d438b392fb77666cd769dd0623008da19da5bcac1920c109` | [upload tx](https://stellar.expert/explorer/testnet/tx/4ca717a71501845f3ba571b9255dd1915768d0eb7c3b7a86c8014de99b821eae) (ledger 6292777) |
| V2 vault WASM | Stellar Testnet | `fb5e5dcc1fe797fbb646e75ea097e5061248196891c0f45b2b784b9611259724` | [manifest](https://github.com/Stellar-Policy-Pay/backend/blob/main/docs/deployments/production-vercel-2026-12-18.json) |
| V1 legacy vault WASM | Stellar Testnet | `008fe4db6e979fa828b6aee17a0f50163f0b7fe51f7b79d5ed4354dc6527441b` | [manifest](https://github.com/Stellar-Policy-Pay/backend/blob/main/docs/deployments/testnet.json) |
| **V3 verification vault** | Stellar Testnet | `CAAVQT4ZNQDZ5IOT5FC6L6TOIW4MS32J43OHOV7CE7XEZUUGNHB4YK57` | [contract](https://stellar.expert/explorer/testnet/contract/CAAVQT4ZNQDZ5IOT5FC6L6TOIW4MS32J43OHOV7CE7XEZUUGNHB4YK57) |
| **Dave CCTP vault** (V3) | Stellar Testnet | `CAIU7P2AGUQCID6KPLD5KBQWAKYRFCFIR5PHJNNR4FBGWKWEESKLHDH7` | [contract](https://stellar.expert/explorer/testnet/contract/CAIU7P2AGUQCID6KPLD5KBQWAKYRFCFIR5PHJNNR4FBGWKWEESKLHDH7) |
| Hosted baseline vault | Stellar Testnet | `CBR2JT2TBCPKKP6KSH6AGFXDDG4L2IG3AD3MHZ2FTEWQDV6D4D7SS6FQ` | [contract](https://stellar.expert/explorer/testnet/contract/CBR2JT2TBCPKKP6KSH6AGFXDDG4L2IG3AD3MHZ2FTEWQDV6D4D7SS6FQ) |
| V2 owner-key vault | Stellar Testnet | `CCKWR7M5GZS7P2AGEO5I5CAQCFOY5RCRTPYNFI7AILU5SRKNTD3IFFAK` | [contract](https://stellar.expert/explorer/testnet/contract/CCKWR7M5GZS7P2AGEO5I5CAQCFOY5RCRTPYNFI7AILU5SRKNTD3IFFAK) |
| CCTP V1 / passkey vault | Stellar Testnet | `CCYB5EHNKDLW4HYCTBDPQXNA3I4XHWVYMPME6B2EI6YNYQ5DVYUFLTZI` | [contract](https://stellar.expert/explorer/testnet/contract/CCYB5EHNKDLW4HYCTBDPQXNA3I4XHWVYMPME6B2EI6YNYQ5DVYUFLTZI) |
| Legacy user vault (V1) | Stellar Testnet | `CDD4JBJV6UQXM4L4NWHCOQ42Q2JXQMDC3UM3EFU6T7KRTTBQGUXYYXVM` | [contract](https://stellar.expert/explorer/testnet/contract/CDD4JBJV6UQXM4L4NWHCOQ42Q2JXQMDC3UM3EFU6T7KRTTBQGUXYYXVM) |
| Passkey verifier | Stellar Testnet | `CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F` | [contract](https://stellar.expert/explorer/testnet/contract/CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F) |
| CCTP forwarder | Stellar Testnet | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` | [contract](https://stellar.expert/explorer/testnet/contract/CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ) |
| Circle TokenMessengerMinter | Stellar Testnet | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` | [contract](https://stellar.expert/explorer/testnet/contract/CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP) |
| Circle USDC Stellar Asset Contract | Stellar Testnet | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | [contract](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |
| USDC issuer | Stellar Testnet | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` | [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) |
| **GenLayer AgentMandate reviewer** | GenLayer StudioNet (chain 61999) | `0x51c27A76F6b2bD6D8311F18fba3D12907D8f61B2` | [deployment tx](https://github.com/Stellar-Policy-Pay/backend/blob/main/docs/deployments/production-vercel-2026-12-18.json) · [explorer root](https://explorer-studio.genlayer.com) |
| Base Sepolia USDC | Base Sepolia (chain 84532, CCTP domain 6) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | [Blockscout](https://base-sepolia.blockscout.com/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| Base Sepolia TokenMessenger | Base Sepolia | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` | [Blockscout](https://base-sepolia.blockscout.com/address/0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA) |
| Base Sepolia MessageTransmitter | Base Sepolia | `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` | [Blockscout](https://base-sepolia.blockscout.com/address/0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275) |
| 1Shot relayer target | Base Sepolia | `0xf1ef956eff4181Ce913b664713515996858B9Ca9` | [Blockscout](https://base-sepolia.blockscout.com/address/0xf1ef956eff4181Ce913b664713515996858B9Ca9) |
| 1Shot fee collector / relayer | Base Sepolia | `0xE52FdaDb83C03Ab67D2d91f331bAb6251347e34a` | [Blockscout](https://base-sepolia.blockscout.com/address/0xE52FDaDb83C03Ab67D2d91f331bAb6251347e34a) |

> GenLayer explorer status: the StudioNet explorer root returns `200`. Deep-link transaction paths were not reliably reachable during verification, so this dossier publishes the exact GenLayer hashes and the deployment manifest instead of inventing a deep URL.

### 6.2 End-to-end agent payments

#### A. Spotify 0.01 USDC — Stellar vault → Base Sepolia via Circle CCTP (primary proof)

| Field | Value |
| --- | --- |
| Vault | `CAIU7P2AGUQCID6KPLD5KBQWAKYRFCFIR5PHJNNR4FBGWKWEESKLHDH7` (V3, "Dave CCTP") |
| Recipient | `0x5905c9Dea6Ae52AA0947D8F7F218263889eDfC4E` (Base Sepolia) |
| Request ID | `0xe0e3def41a3a84975cc1cfb7b7fe8fd6619427e79cd006dbbc33ab18cef827fd` |
| Status | `settled` · `approved` · `paid: true` |
| GenLayer reviewer tx | `0xcd1e006b5f22e8ee72e650daaceda4f893536e6411047ddf4288906a9fe2770e` |
| Stellar source tx | [`e3eefc01fec2c6c6cdcb3075fdd90ce65ca7dbdfdea4d9d1145ad41e6d60225d`](https://stellar.expert/explorer/testnet/tx/e3eefc01fec2c6c6cdcb3075fdd90ce65ca7dbdfdea4d9d1145ad41e6d60225d) (ledger 6311724) |
| Stellar Horizon operation | [invoke_host_function](https://horizon-testnet.stellar.org/transactions/e3eefc01fec2c6c6cdcb3075fdd90ce65ca7dbdfdea4d9d1145ad41e6d60225d/operations) — 0.01 USDC transfer from vault to Circle TokenMessenger and burn |
| Base Sepolia destination tx | [`0x26f8b9d7cfb248daf0ae6bef8b2444416b03ef254b3ecb8ed26ba4a33360f045`](https://base-sepolia.blockscout.com/tx/0x26f8b9d7cfb248daf0ae6bef8b2444416b03ef254b3ecb8ed26ba4a33360f045) (block 73302268) |
| Destination execution | 1Shot relayer executes the destination mint through the MetaMask DelegationManager (`redeemDelegations`) |
| Bridge state | `complete` |
| Public explorer | [Open request](https://stellar-policy-pay.vercel.app/scan?request=0xe0e3def41a3a84975cc1cfb7b7fe8fd6619427e79cd006dbbc33ab18cef827fd) |

This is a real December 16 billing-cycle retry of a Spotify payment that first failed on Stellar because the requested Stellar recipient had no USDC trustline. The owner re-requested the payment to the allowlisted EVM address; the vault burned through CCTP and the 1Shot relayer delivered the USDC on Base Sepolia.

#### B. V3 CCTP verification payout — 0.01 USDC

| Field | Value |
| --- | --- |
| Vault | `CAAVQT4ZNQDZ5IOT5FC6L6TOIW4MS32J43OHOV7CE7XEZUUGNHB4YK57` |
| Request ID | `0x419b4e57e8faf7efc4d97d2f1d3e2a96ed5d84d8f15e9b5cfab5f83a9deabeef` |
| Status | `settled` · `approved` · `paid: true` |
| GenLayer tx | `0x6c454dc88334a60e7ec82f3599b63ff876e33372f28ae169d7975605fd979e54` |
| Stellar source tx | [`a94d621c6a6b93531a7c654c1044197742f78f9be47816df4938c412365d7711`](https://stellar.expert/explorer/testnet/tx/a94d621c6a6b93531a7c654c1044197742f78f9be47816df4938c412365d7711) (ledger 6304757) |
| Base Sepolia destination tx | [`0x2ded5fa98c3a242ea5abc856bc0d03f1d110cdbcad46bc5fe73326c726f2cbea`](https://base-sepolia.blockscout.com/tx/0x2ded5fa98c3a242ea5abc856bc0d03f1d110cdbcad46bc5fe73326c726f2cbea) (block 73128064) |
| Public explorer | [Open request](https://stellar-policy-pay.vercel.app/scan?request=0x419b4e57e8faf7efc4d97d2f1d3e2a96ed5d84d8f15e9b5cfab5f83a9deabeef) |

#### C. V3 direct Stellar payout — 0.001 USDC

| Field | Value |
| --- | --- |
| Vault | `CAAVQT4ZNQDZ5IOT5FC6L6TOIW4MS32J43OHOV7CE7XEZUUGNHB4YK57` |
| Recipient | `GDVIEIGDYPGXV74XRG2QCAF4NZJ6UQFNACY542PCROL4UGULOVBC6FO6` |
| Request ID | `0xd2dc680e2a605b9a5152c54392d744db02bae6af6e8fe70162888889b97708b6` |
| Status | `settled` · `approved` · `paid: true` |
| GenLayer tx | `0x0ab5078eeaf28c8396db985cad6e5c79ceba120aa79f7284a9a7d8272a750c3d` |
| Stellar tx | [`2f2bf1f151ea4ac06f50e57b24c671fb758d749399294e9d7b1c7b0f0fbd60e9`](https://stellar.expert/explorer/testnet/tx/2f2bf1f151ea4ac06f50e57b24c671fb758d749399294e9d7b1c7b0f0fbd60e9) (ledger 6306929) |
| Public explorer | [Open request](https://stellar-policy-pay.vercel.app/scan?request=0xd2dc680e2a605b9a5152c54392d744db02bae6af6e8fe70162888889b97708b6) |

Idempotency replay was verified on this request: a duplicate POST with the same `Idempotency-Key` header returned `202` with the same request ID and did not create a second payment.

#### D. Hosted baseline payout — 0.01 USDC

| Field | Value |
| --- | --- |
| Vault | `CBR2JT2TBCPKKP6KSH6AGFXDDG4L2IG3AD3MHZ2FTEWQDV6D4D7SS6FQ` |
| Request ID | `0x5ca0252bebe1153e2d344c8c58d68d68bce4cb87450d995138f75a5fed587d33` |
| Status | `settled` · `approved` · `paid: true` |
| Stellar tx | [`4656e117e325f5cf1c5bcc7669af477182f8707533ed225b8916b42eac254013`](https://stellar.expert/explorer/testnet/tx/4656e117e325f5cf1c5bcc7669af477182f8707533ed225b8916b42eac254013) (ledger 5977074) |
| Vault setup tx | [`da478f67233cb1bb9911378d44bbd88148706cba2277ff139489548cb84e57b3`](https://stellar.expert/explorer/testnet/tx/da478f67233cb1bb9911378d44bbd88148706cba2277ff139489548cb84e57b3) |
| Funding tx | [`0f7cd3bfac6b23c7f37aad2af103034960e4d0337ddba024e4a742e7ba9f1ae1`](https://stellar.expert/explorer/testnet/tx/0f7cd3bfac6b23c7f37aad2af103034960e4d0337ddba024e4a742e7ba9f1ae1) |

### 6.3 Circle CCTP deposits and withdrawals

#### Deposit: Base Sepolia → Stellar Testnet (0.1 USDC)

| Step | Transaction |
| --- | --- |
| Base Sepolia approval | [`0xc940662be6b33a49f39d4493b4b17f454e6e294c3ad364550f76912531db9ce1`](https://base-sepolia.blockscout.com/tx/0xc940662be6b33a49f39d4493b4b17f454e6e294c3ad364550f76912531db9ce1) |
| Base Sepolia CCTP burn | [`0x0ac068fb5e7273c7ba5fc13d35caf8f39597ac475feb00e4f83c6ad2c9344b82`](https://base-sepolia.blockscout.com/tx/0x0ac068fb5e7273c7ba5fc13d35caf8f39597ac475feb00e4f83c6ad2c9344b82) (block 72301653) |
| Stellar `mint_and_forward` | [`ef6b6a246a64613b3dc6364a2e29b2e4667dfd11b33133e7ea4fa0465ffe4dfe`](https://stellar.expert/explorer/testnet/tx/ef6b6a246a64613b3dc6364a2e29b2e4667dfd11b33133e7ea4fa0465ffe4dfe) (ledger 6272146) |
| Record | [`production-vercel-2026-12-16.json`](docs/deployments/production-vercel-2026-12-16.json) |

#### Withdrawal: Stellar Testnet → Base Sepolia (0.1 USDC)

| Step | Transaction |
| --- | --- |
| Stellar CCTP burn (passkey-signed) | [`e7cb8f512318b4cfe79397f9272bd3c1c1c712ebc85af21c93f2c4d2e7f82f66`](https://stellar.expert/explorer/testnet/tx/e7cb8f512318b4cfe79397f9272bd3c1c1c712ebc85af21c93f2c4d2e7f82f66) (ledger 6274565) |
| Base Sepolia `receiveMessage` mint | [`0x727e8902cc46f9c2316a490d073ca4d30323381c512cc15eed99803399acd72e`](https://base-sepolia.blockscout.com/tx/0x727e8902cc46f9c2316a490d073ca4d30323381c512cc15eed99803399acd72e) (block 72373189) |

### 6.4 V3 vault lifecycle (setup and funding)

| Step | Transaction |
| --- | --- |
| V3 vault setup (`CAAVQ…`) | [`d6ae8ae349fd7b48d01755423e138beee6c96b7df960a9c42d66e19c546731b3`](https://stellar.expert/explorer/testnet/tx/d6ae8ae349fd7b48d01755423e138beee6c96b7df960a9c42d66e19c546731b3) (ledger 6304664) |
| Funding 0.03 USDC | [`5141ae60ed21b5e0795e87f3a6cfb149882ebca6454746fc9c5dd17d355089a2`](https://stellar.expert/explorer/testnet/tx/5141ae60ed21b5e0795e87f3a6cfb149882ebca6454746fc9c5dd17d355089a2) (ledger 6304679) |
| Balance after verification | `0.019` USDC · weekly spent `0.011` · daily spent `0.001` |

### 6.5 Non-paid and negative outcomes (no funds moved)

| Request | Service / amount | Outcome | Why no payout |
| --- | --- | --- | --- |
| [`0x21568564…`](https://stellar-policy-pay.vercel.app/scan?request=0x215685640a8d5bd91af47c1a4f58f270420c7002a6bb0f0f3863a158851cb89b) | Spotify · 0.01 USDC | `rejected` | Purpose said "for today" (2026-12-18) while the mandate restricts Spotify Premium to the 16th of each month. GenLayer tx: `0xade7a8af466106321d40e1b2a1ba1f597beea72766a7684cf43b2bba9f83ea2c`. |
| [`0xf91fcee0…`](https://stellar-policy-pay.vercel.app/scan?request=0xf91fcee0de8a55a31b26d5e29a530d42c6868fe2348cd52c3170ac7d0ff8b4f8) | X Premium · 0.01 USDC | `needs_information` | Evidence did not link the transfer to X Premium billing/routing details. GenLayer tx: `0x49136af4c21ba60ed89cbd498ae8748ef44ab93bae5382cc2083a4eaff01b918`. |
| `0x6bc8cecd…` | Protocol verification · 0.001 USDC | `needs_information` | Header-only idempotency replay test; GenLayer asked for a clearer purpose. |
| [`0x970bf8f9…`](https://stellar-policy-pay.vercel.app/scan?request=0x970bf8f9f1ccbb5aace3ec9faea128180b1daa14cfab5f59c96d822ee0552ba5) | Spotify · 0.01 USDC | `failed` | Approved by GenLayer, then Stellar simulation failed because recipient `GDHEBL6LBVF3CNXOQQ6HA3EUGXWPVOJRDXRE2HW7VNPCW6NYNFCBTQPF` had XLM but no Circle Testnet USDC trustline. No payout; the payment was re-routed via CCTP to an EVM address. |
| `0x962c4e30…` | personal-market-feed · 0.001 USDC | `rejected` | Outside the mandate. |

### 6.6 CCTP route coverage (honest)

- `/api/chains` lists **30 Circle CCTP testnet domains**.
- **Live-verified:** Base Sepolia (domain 6) ↔ Stellar Testnet (domain 27), both directions.
- **Enabled in the chain/policy list:** Base Sepolia and Arbitrum Sepolia. Arbitrum Sepolia is **not** live-verified: 1Shot does not support it, and the direct relayer wallet `0x3610a353F24A5f6c48Ba8e2B86b594711f77726b` has 0 ETH on Arbitrum Sepolia. Funding that wallet with Arbitrum Sepolia ETH would allow a direct mint test.
- **Code present, not live-verified:** Solana Devnet, Aptos Testnet, Starknet Sepolia.
- **Disabled:** Sui Testnet (Circle Sandbox rejected both Stellar–Sui directions).
- The policy accepts **one bare EVM address** that applies across CCTP EVM chains; the agent selects `destination_chain` at request time. Execution is gated by `SPP_CCTP_VERIFIED_DIRECTIONS`.

---

## 7. Screenshots

All screenshots are from the deployed app and were checked for secrets. Signed-in workspace screenshots use the demo owner account only.

### Landing and discovery

![Landing hero on desktop](docs/submission/screenshots/01-landing-hero-desktop.png)

![Landing workflow on desktop](docs/submission/screenshots/02-landing-workflow-desktop.png)

![Landing page on mobile](docs/submission/screenshots/07-landing-mobile.png)

### Public request explorer (`/scan`)

![Explorer listing on desktop](docs/submission/screenshots/03-explorer-desktop.png)

![Settled request detail with verdict and transaction links](docs/submission/screenshots/04-explorer-settled-request.png)

![Explorer on mobile](docs/submission/screenshots/08-explorer-mobile.png)

### Developer docs (`/docs`)

![Developer documentation](docs/submission/screenshots/05-docs-desktop.png)

### Workspace — signed out

![Workspace sign-in](docs/submission/screenshots/06-workspace-signed-out.png)

### Workspace — vault sections

![Vault overview and funding](docs/submission/screenshots/09-workspace-vault-overview.png)

![Policy editor](docs/submission/screenshots/10-workspace-policy.png)

![Request history](docs/submission/screenshots/11-workspace-history.png)

![Agent request statistics](docs/submission/screenshots/12-workspace-stats.png)

### Workspace — V3 CCTP-enabled vault

![V3 vault overview](docs/submission/screenshots/13-workspace-v3-overview.png)

![V3 policy with cross-chain destination](docs/submission/screenshots/14-workspace-v3-policy.png)

![V3 request history](docs/submission/screenshots/15-workspace-v3-history.png)

![V3 request statistics](docs/submission/screenshots/16-workspace-v3-stats.png)

---

## 8. API, MCP server, and agent skill

### 8.1 REST API surface

| Route | Purpose |
| --- | --- |
| `GET /healthz` | Readiness probe (`{"success":true,"data":{"status":"ready"}}`). |
| `GET /api/config` | Public Stellar network, USDC contract, issuer, executor, feature flags. |
| `GET /api/chains` | CCTP testnet registry with `spendEnabled` per chain. |
| `GET /api/explorer/requests?limit=N` | Public newest requests for `/scan` (limit ≤ 100). |
| `GET /api/explorer/requests/:id` | Public request detail: verdict, reasoning, route, paid flag, source/destination tx links, bridge state. |
| `GET /api/demo/x402/data` | Sample x402 v2 paid endpoint; returns `402` with `PAYMENT-REQUIRED`. |
| `POST /api/v1/spend`, `POST /api/v1/payments` | Submit a spend request (`202`, polling URL, `Retry-After: 10`). Accepts `Idempotency-Key` header or body `idempotencyKey`. |
| `POST /api/v1/payments/preflight` | Dry-run allowlist, recipient readiness, budgets, and balance. |
| `GET /api/v1/payments/:id` | Poll request status, decision, reasoning, transaction references. |
| `GET /api/v1/payments` | List newest requests for the vault (limit 1–100). |
| `GET /api/v1/requests`, `POST /api/v1/requests/recover` | Alias list and idempotency-key recovery. |
| `GET /api/v1/policy` | Safe policy summary: settlement chain, token, binding status, warnings. Caps, policy text, and recipient lists are withheld. |
| `GET /api/v1/balance` | Token balance, weekly spend/cap/availability, per-transaction cap, `ready_to_spend`, blockers. |
| `GET /api/v1/stats` | Request counts by status, settled volume, success rate, 30-day activity. |
| `GET /api/v1/profile` | Vault identity, balance, policy summary, synchronization state, spend totals. |
| `GET /api/v1/chains` | Supported chains for the authenticated agent. |
| `POST /api/v1/x402/authorizations`, `GET .../:id`, `POST .../:id/receipt` | Request policy review, retrieve scoped x402 payload, attach settlement hash. |
| `POST /api/telegram/webhook` | Authenticated Telegram webhook. |
| `POST /api/auth/passkey/options`, `POST /api/auth/passkey/verify`, `GET /api/auth/session`, `POST /api/auth/logout` | Passkey smart-account session. |
| `POST /api/auth/challenge`, `POST /api/auth/verify` | Wallet SEP-53 session. |
| `POST /api/owner/setup`, `POST /api/owner/confirm`, `GET /api/owner/agents`, `GET /api/owner/balance`, `POST /api/owner/telegram/pair`, `POST /api/owner/telegram/unlink` | Owner vault and Telegram operations. |
| `GET /api/owner/bridge/routes`, `GET/POST /api/owner/agents/:vault/bridge-transfers`, `POST .../:id/submit` | CCTP deposit/withdrawal preparation and tracking. |

Errors use `{ "success": false, "error": { "code": "...", "message": "...", "requestId": "..." } }` with machine-readable codes and recovery guidance. `X-Request-Id` is returned on every response. Rate limits return `429` with `Retry-After`.

### 8.2 MCP server (`backend/mcp/`)

The server is a stdio MCP process scoped to one vault key. It exposes:

- **16 tools:** `agentpay_get_config`, `agentpay_get_vault`, `agentpay_get_policy`, `agentpay_get_balance`, `agentpay_get_chains`, `agentpay_list_recipients`, `agentpay_get_stats`, `agentpay_check_payment`, `agentpay_request_payment`, `agentpay_payment_status`, `agentpay_payment_history`, `agentpay_recover_payment`, `agentpay_explorer_search`, `agentpay_explorer_request`, `agentpay_explain_error`, `agentpay_get_error_catalog`.
- **8 resources + 1 template:** `agentpay://config`, `agentpay://vault/profile`, `agentpay://vault/policy`, `agentpay://vault/stats`, `agentpay://vault/balance`, `agentpay://chains`, `agentpay://errors`, `agentpay://schema`, and `agentpay://payments/{id}`.
- **4 prompts:** `pay_invoice`, `reconcile_payment`, `review_spending`, `explain_failure`.

Example client configuration (`mcp.json` / Cursor / OpenClaw / Claude Desktop):

```json
{
  "mcpServers": {
    "stellar-policy-pay": {
      "command": "node",
      "args": ["/absolute/path/to/backend/dist/mcp/server.js"],
      "env": {
        "AGENTPAY_BASE_URL": "https://stellar-policy-pay-api.vercel.app",
        "AGENTPAY_API_KEY": "<vault-scoped spp_ key>"
      }
    }
  }
}
```

Codex CLI registration:

```sh
codex mcp add stellar-policy-pay \
  --env AGENTPAY_BASE_URL=https://stellar-policy-pay-api.vercel.app \
  --env AGENTPAY_API_KEY="$SPP_AGENT_API_KEY" \
  -- node "$PWD/dist/mcp/server.js"
```

Verify registration and schemas without live credentials:

```sh
cd backend
npm ci
npm run mcp:verify
```

Owner-only operations (vault creation, funding, withdrawals, policy edits, key rotation, pause/revoke, passkey signing) are intentionally **not** exposed through MCP or the agent key. They stay in the owner workspace.

### 8.3 Agent skill (`backend/skills/stellar-policy-pay/`)

- `SKILL.md` — mental model, canonical workflows, invariants and footguns, error-recovery matrix.
- `references/api-and-schemas.md` — full endpoint/tool/resource reference with payloads and examples.
- `references/error-codes.md` — every machine-readable error code, meaning, and recovery path.
- `references/workflows-and-examples.md` — end-to-end traces for direct and cross-chain payments, recovery, and negative cases.
- `references/workspace-and-cctp.md` — owner workspace, CCTP route behavior, and legacy-vault handling.

---

## 9. Telegram bot (`@stellarpolicypaybot`)

The bot is a private-chat companion for owners and agents:

- Open **[t.me/stellarpolicypaybot](https://t.me/stellarpolicypaybot)** and send `/help`. The command menu is registered with BotFather (11 commands) so typing `/` surfaces the full list.
- Send `/start` in a private chat to receive a one-use pairing link to `/workspace`. Confirming links the chat to the owner's vault.
- Commands:
  - `/request <service> <amount> <recipient> [chain] [purpose]` — submit an agent payment request (supports a cross-chain destination such as `base-sepolia`).
  - `/status <request-id>` — check verdict and payout for a request.
  - `/requests` — list recent requests.
  - `/balance`, `/vault` — balances and spending readiness.
  - `/policy` — active policy summary.
  - `/history`, `/activity` — recent requests and bridge activity.
  - `/stats` — request and settlement statistics.
  - `/help` — command list.
- When a Telegram-created request is pending, the bot watches its status and pushes verdict/settlement updates back to the chat with a link to `/scan?request=...`.

Operational evidence: the production webhook is registered at `https://stellar-policy-pay-api.vercel.app/api/telegram/webhook`, has 0 pending updates, and a synthetic `/requests` update (ID `1797558383378`) was accepted with HTTP 200.

---

## 10. Passkey smart account and fee sponsorship

- Passkey registration/sign-in uses WebAuthn (`@simplewebauthn/server`) and a Stellar smart account. The browser origin is pinned with `SPP_APP_ORIGIN`.
- The vault can be owned by the passkey smart account rather than a seed-phrase key.
- A dedicated Stellar sponsor account pays network fees for passkey-owned vault actions and CCTP mints (default 100 XLM fee cap, configurable). A sign-in can resume a pending account deployment.
- Wallet-based owners keep their own key; no private key or seed phrase is sent to the backend.

---

## 11. x402 demo merchant

`GET /api/demo/x402/data` returns `402 Payment Required` with an x402 v2 `PAYMENT-REQUIRED` header. On 2026-12-20 the live challenge was:

- `x402Version`: `2`
- resource: `https://stellar-policy-pay.vercel.app/api/demo/x402/data`
- network: `stellar:testnet`
- asset: `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
- `payTo`: `GDVIEIGDYPGXV74XRG2QCAF4NZJ6UQFNACY542PCROL4UGULOVBC6FO6`
- amount: `100000` base units (0.01 USDC)
- `extra.areFeesSponsored`: `true`
- max timeout: 300 seconds

The vault's `__check_auth` validates the exact x402 authorization against the same policy. The 402 challenge and headers are live-verified; full end-to-end x402 settlement is covered by the backend test suite and is not claimed as a fresh live settlement in this dossier. Settlement is **USDC only** — EURC, USDT0, and MPP are not implemented.

---

## 12. What to test

| Test | How | Expected |
| --- | --- | --- |
| Public explorer loads | Open `/scan` logged out | Glossy request cards with status, verdict, amount, route |
| Settled request detail | Search `0xe0e3def41a3a84975cc1cfb7b7fe8fd6619427e79cd006dbbc33ab18cef827fd` | `settled`, `approved`, `paid: true`, GenLayer hash, Stellar + Base Sepolia tx links |
| Rejected request | Search `0x215685640a8d5bd91af47c1a4f58f270420c7002a6bb0f0f3863a158851cb89b` | `rejected`, no transaction hash, mandate-mismatch reasoning |
| Needs-information request | Search `0xf91fcee0de8a55a31b26d5e29a530d42c6868fe2348cd52c3170ac7d0ff8b4f8` | `needs_information`, `paid: false` |
| Failed simulation (missing trustline) | Search `0x970bf8f9f1ccbb5aace3ec9faea128180b1daa14cfab5f59c96d822ee0552ba5` | `failed`, no payout, trustline explanation |
| API health | `curl -sS https://stellar-policy-pay-api.vercel.app/healthz` | `200`, `{"success":true,"data":{"status":"ready"}}` |
| Unauthenticated agent API | `curl -i https://stellar-policy-pay-api.vercel.app/api/v1/payments` | `401` with `WWW-Authenticate: Bearer` and structured error |
| CORS preflight | `curl -i -X OPTIONS https://stellar-policy-pay-api.vercel.app/api/v1/spend -H 'Origin: https://stellar-policy-pay.vercel.app' -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: authorization,idempotency-key,content-type'` | `204`, origin and headers allowed |
| x402 challenge | `curl -sS -D - https://stellar-policy-pay-api.vercel.app/api/demo/x402/data` | `402` with `PAYMENT-REQUIRED` |
| Telegram menu | Open [@stellarpolicypaybot](https://t.me/stellarpolicypaybot), type `/` | Full command list pops up |
| Telegram pairing | Send `/start` in a private chat | Pairing link opens `/workspace`; after confirmation `/vault` and `/activity` work |
| Idempotent retry | Submit the same payload + key twice | Same request ID; no second payment |
| Idempotency conflict | Reuse a key with a different amount/recipient | `409 IDEMPOTENCY_CONFLICT` |
| Rate limit | Exceed 60 writes/minute for one key | `429` with `Retry-After` |
| Policy edit | Change limits/recipients in `/workspace`, sign | New on-chain policy version; new API key needed after policy change |
| Pause / revoke | Pause from the owner workspace | Future payouts blocked; owner can still withdraw |
| CCTP deposit | Send Circle Testnet USDC from Base Sepolia | Stellar vault receives USDC after Circle attestation |
| CCTP withdrawal | Withdraw from the workspace to an allowlisted EVM address | Stellar burn + destination mint; both links appear in the explorer |
| Legacy V1 vault | Open the legacy vault in `/workspace` | Clear CCTP-upgrade warning and a path to create a V3 replacement vault |
| Local quality gates | `backend`: `npm run typecheck && npm run test:coverage && npm run build && npm run mcp:verify` · `frontend`: `npm run typecheck && npm run test:coverage && npm run build && npm run test:e2e` · `contracts`: `cargo fmt --all -- --check && cargo test --locked && cargo clippy --locked --all-targets --all-features -- -D warnings` | All pass |

---

## 13. Honest limitations and unfinished work

We would rather show a working product with explicit boundaries than claim unfinished work.

1. **No AMM, orderbook, swap, or prediction market exists in this repository.** The vault is a spending-policy treasury, not a trading venue. Do not expect market-making or token swaps.
2. **CCTP coverage is narrower than the 30-chain registry.** Only Base Sepolia ↔ Stellar Testnet is live-verified. Arbitrum Sepolia is enabled in the chain list/policy but not live-verified because 1Shot does not support it and the direct relayer has 0 ETH there. Solana Devnet, Aptos Testnet, and Starknet Sepolia have code but are not live-verified. Sui is disabled because Circle Sandbox rejected Stellar–Sui.
3. **The 1Shot relayer path is live on Base Sepolia only.** It uses the 1Shot relayer API and a delegation-based destination execution (`redeemDelegations`). The relayer wallet on Base Sepolia is funded; no manual faucet funding is required for the verified route. If you want Arbitrum Sepolia live, fund `0x3610a353F24A5f6c48Ba8e2B86b594711f77726b` with Arbitrum Sepolia ETH.
4. **Legacy V1 vault cannot store CCTP destinations.** `CDD4JBJV6UQXM4L4NWHCOQ42Q2JXQMDC3UM3EFU6T7KRTTBQGUXYYXVM` has 20 USDC and is not upgradeable in place. The UI detects this and guides the owner to withdraw, create a V3 replacement vault, and fund it. The 20 USDC remains in the legacy vault.
5. **Stellar recipient `GDHEBL6LBVF3CNXOQQ6HA3EUGXWPVOJRDXRE2HW7VNPCW6NYNFCBTQPF` has no Circle Testnet USDC trustline.** The original Spotify payout to that address failed simulation without moving funds. The corrected Spotify payment was delivered via CCTP to the owner's allowlisted EVM address.
6. **X Premium request was not paid.** Request `0xf91fcee0…` returned `needs_information`; the evidence did not satisfy the mandate. No payout was attempted.
7. **x402 is USDC-only.** There is no EURC, USDT0, or MPP settlement. The live 402 challenge is verified; a fresh live x402 settlement is not claimed.
8. **No demo video yet.** Screenshots and live links are provided; a public video URL is still to be recorded.
9. **No Stellar Registry verified-source badge.** The V3 WASM is uploaded and verifiable on-chain, but the Registry reproducible-build badge is not published.
10. **Vercel projects are not Git-linked for automatic push deploys.** Production was deployed from pushed GitHub commits through the Vercel REST API. GitHub Actions CI runs on every push/PR; the Vercel deployment step is manual/API-driven.
11. **Moderate transitive advisory.** `uuid@9.0.1` via `@metamask/utils` is reported by Dependabot. It is not force-overridden because `@metamask/utils` pins `uuid ^9.0.1`; `npm audit --omit=dev --audit-level=high` passes.
12. **Local fixture coverage vs live coverage.** Unit/integration/E2E suites use fixtures for deterministic tests; the live evidence in section 6 is separate and independently verifiable on chain.

---

## 14. Milestones

| Milestone | Status | Evidence |
| --- | --- | --- |
| 1. Governed testnet payments — vault, GenLayer mandate, scoped agent keys, automatic settlement, public explorer, REST/MCP/skill | **Implemented & live** | Section 6 transactions; `/scan`; 220 backend tests, 60 frontend tests, 17 E2E tests |
| 2. Cross-chain treasury — Circle CCTP deposit/withdraw, 1Shot relayer, EVM destination allowlists, one EVM address across CCTP EVM chains | **Implemented & live for Base Sepolia ↔ Stellar Testnet** | Section 6.2–6.3; `/api/chains` |
| 3. Passkey + sponsored onboarding and Telegram bot | **Implemented & live** | Workspace passkey flow; `@stellarpolicypaybot` webhook 200 and 11-command menu |
| 4. Public request explorer and agent observability | **Implemented & live** | `/scan`, `/api/explorer/requests`, request history and statistics tabs |
| 5. MCP server and protocol-level agent skill | **Implemented & verified** | `npm run mcp:verify`; `backend/skills/stellar-policy-pay/` |
| 6. CI/CD and production deployment | **Green** | GitHub Actions workflows on backend, frontend, contracts; Vercel production |
| 7. Demo video and Stellar Registry verified build | **Planned** | Not done |
| 8. Arbitrum Sepolia and additional CCTP destinations live verification | **Planned** | Needs Arbitrum Sepolia ETH for the direct relayer (or 1Shot support) |
| 9. Mainnet hardening: external audit, operational key management, rate-limit tuning, observability/alerts | **Planned** | Testnet-only today |
| 10. Provider integrations and receipt-gated data delivery | **Planned** | Demo x402 endpoint is the first step |

---

## 15. Security, key management, and secrets

- **No secrets are committed.** `.gitignore` in every repository excludes `.env`, `.env.*` (except `.env.example`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*keystore*`, `*.db`, `*.sqlite*`, build caches, and `.vercel/`.
- **No private key or server secret is exposed to the browser.** The frontend only receives `BACKEND_URL` and the server-side `BACKEND_PROXY_TOKEN` (same value as backend `SPP_FRONTEND_PROXY_TOKEN`). Production JS chunks were scanned for secret values and prefixes (`SPP_`, `spp_`, MongoDB URIs, Telegram tokens, private keys) with no findings.
- **Credential boundaries:**
  - Owner wallet/passkey: vault creation, funding, withdrawal, policy, pause/revoke, executor rotation.
  - Agent key: submit requests and read that vault's history; cannot fund, withdraw, edit policy, pause, or rotate keys.
  - Executor key: server-side signer for approved payouts; the vault independently enforces policy and replay protection.
  - GenLayer operator key: registers mandates and submits evaluations; stored separately from the executor key.
  - Telegram token/webhook secret: server-side only.
- **Signed API keys** are HMAC-signed, expire after 30 days (`spp_` prefix), and are bound to agent, treasury, policy version, settlement chain, and token. Legacy unsigned keys are flagged with a rotation warning.
- **Incident response:** rotating an agent key invalidates the old key immediately. To stop payouts, sign `pause` or `revoke` (advances policy version), confirm on chain, and reconcile any recorded hashes. The owner can always withdraw remaining USDC.
- **Secret scan:** performed before commit across working trees and `git log -p` for `spp_`, `PRIVATE KEY`, `mongodb+srv`, Telegram token patterns, and `.env`/`TG.env` files.

Environment variable names (values are never committed):

- Backend/Vercel: `SPP_APP_ORIGIN`, `SPP_MONGODB_URI`, `SPP_MONGODB_DATABASE`, `SPP_MONGODB_COLLECTION`, `SPP_STELLAR_RPC_URL`, `SPP_PUBLIC_STELLAR_RPC_URL`, `SPP_EXECUTOR_SECRET`, `SPP_TREASURY_WASM_HASH`, `SPP_VAULT_V2_WASM_HASH`, `SPP_VAULT_V3_WASM_HASH`, `SPP_STELLAR_SPONSOR_SECRET`, `SPP_SPONSOR_FEE_LIMIT_STROOPS`, `SPP_CCTP_STELLAR_RELAYER_SECRET`, `SPP_CCTP_STELLAR_MINT_FEE_LIMIT_STROOPS`, `SPP_CCTP_EVM_RELAYER_KEY`, `SPP_CCTP_EVM_RPC_URLS`, `SPP_CCTP_VERIFIED_DIRECTIONS`, `SPP_CCTP_1SHOT_ENABLED`, `SPP_CCTP_1SHOT_URL`, `SPP_CCTP_1SHOT_DELEGATION_SECRET`, `SPP_TELEGRAM_BOT_TOKEN`, `SPP_TELEGRAM_BOT_USERNAME`, `SPP_TELEGRAM_WEBHOOK_SECRET`, `SPP_X402_MERCHANT_RECIPIENT`, `SPP_X402_FACILITATOR_API_KEY`, `SPP_FRONTEND_PROXY_TOKEN`, `SPP_GENLAYER_RPC_URL`, `SPP_GENLAYER_PRIVATE_KEY`, `SPP_GENLAYER_CONTRACT`, `SPP_GITHUB_WAKE_TOKEN`, `SPP_GITHUB_WAKE_REPOSITORY`, `SPP_GITHUB_WAKE_REF`, `CRON_SECRET`, plus optional Solana/Aptos/Starknet relayer variables.
- Frontend/Vercel: `BACKEND_URL`, `BACKEND_PROXY_TOKEN`, optional `NEXT_PUBLIC_SPP_CCTP_PAYMASTERS`.
- GitHub Actions: the backend reconciliation workflow uses repository variables/secrets for the same store and Testnet signers (see `.github/workflows/reconcile.yml`).

---

## 16. How to run

### 16.1 Use the hosted demo (recommended for judges)

Open **[stellar-policy-pay.vercel.app](https://stellar-policy-pay.vercel.app)**. No deployment protection or login is required to browse `/scan`, `/docs`, or the landing page. The API is at **[stellar-policy-pay-api.vercel.app](https://stellar-policy-pay-api.vercel.app/healthz)**.

### 16.2 Run locally

Prerequisites: Node.js 22.12+, Rust 1.91+ with `wasm32v1-none`, Stellar CLI 30.0.1, Python 3 for the GenLayer tests, and a MongoDB-compatible database (local MongoDB or Atlas).

**1. Build and start the API**

```sh
cd backend
cp .env.example .env
# Fill the values described in the table above. Use separate Stellar signers.
npm ci
npm run build
npm start
```

The API listens on `http://127.0.0.1:4000` by default. Verify:

```sh
curl -fsS http://127.0.0.1:4000/healthz
```

**2. Start the frontend**

```sh
cd ../frontend
cp .env.example .env.local
# Default BACKEND_URL is http://127.0.0.1:4000
npm ci
npm run dev
```

Open [http://localhost:3000/workspace](http://localhost:3000/workspace). Keep `SPP_APP_ORIGIN=http://localhost:3000` aligned with the browser origin (scheme, host, and port) for passkey and wallet sessions.

**3. Build and test contracts (optional for local UI)**

```sh
cd ../contracts
rustup target add wasm32v1-none
cargo fmt --all -- --check
cargo test --locked
cargo clippy --locked --all-targets --all-features -- -D warnings
stellar contract build --package stellar-vault
```

The built WASM is written to `target/wasm32v1-none/release/stellar_vault.wasm`. Use Stellar CLI 30.0.1 to build and upload it on Testnet.

**4. Run the quality gates**

```sh
# backend
cd backend
npm run typecheck
npm run test:coverage
npm run mcp:verify

# frontend
cd ../frontend
npm run typecheck
npm run test:coverage
npm run build
npx playwright install chromium
npm run test:e2e

# contracts (Rust + GenLayer Python)
cd ../contracts
python3 -B -m unittest discover -s genlayer/tests
```

**5. Connect an MCP client**

```sh
cd backend
npm run build
codex mcp add stellar-policy-pay \
  --env AGENTPAY_BASE_URL=http://127.0.0.1:4000 \
  --env AGENTPAY_API_KEY="$SPP_AGENT_API_KEY" \
  -- node "$PWD/dist/mcp/server.js"
```

### 16.3 One command to start the demo

With dependencies installed and the backend running, the frontend demo is:

```sh
cd frontend && npm run dev
```

Then open [http://localhost:3000](http://localhost:3000).

---

## 17. Repositories and CI

| Repository | Contents | Latest verified CI |
| --- | --- | --- |
| [Stellar-Policy-Pay/contracts](https://github.com/Stellar-Policy-Pay/contracts) | Soroban vault and GenLayer `AgentMandate` | [Contracts workflow](https://github.com/Stellar-Policy-Pay/contracts/actions/workflows/checks.yml) — run `50160140181` on `88e134b`: **success** |
| [Stellar-Policy-Pay/backend](https://github.com/Stellar-Policy-Pay/backend) | API, worker, MCP server, skill, deployment manifests | [Backend workflow](https://github.com/Stellar-Policy-Pay/backend/actions/workflows/checks.yml) — run `50257464290` on `d3b2d6e`: **success** |
| [Stellar-Policy-Pay/frontend](https://github.com/Stellar-Policy-Pay/frontend) | Next.js workspace, explorer, docs, landing page | [Frontend workflow](https://github.com/Stellar-Policy-Pay/frontend/actions/workflows/checks.yml) — run `50238165687` on `b1920bb`: **success** |
| [Stellar-Policy-Pay/.github](https://github.com/Stellar-Policy-Pay/.github) | Organization profile and contribution guide | — |

Each code repository runs its checks on every push and pull request:

- **Contracts:** `cargo fmt`, `cargo test --locked`, `cargo clippy -D warnings`, WASM release build, GenLayer unittest suite.
- **Backend:** `npm ci`, `npm run typecheck`, `npm run test:coverage`, `npm run build`, `npm run mcp:verify`, `npm audit --omit=dev --audit-level=high`.
- **Frontend:** `npm ci`, `npm run typecheck`, `npm run test:coverage`, `npm run build`, Playwright E2E, `npm audit --omit=dev --audit-level=high`.

The backend also runs a scheduled reconciliation workflow every 10 minutes and on demand.

---

## 18. Wallets

Public addresses only; private keys and secrets live in local ignored `.env` files, Vercel environment variables, and GitHub Actions secrets.

| Role | Network | Address | Status |
| --- | --- | --- | --- |
| Deployer (V3 WASM upload) | Stellar Testnet | `GDQSSQXZX6FAFUTNPQRCE2WVXQI2O443LSLHNJ2MGETFLLH6PSPH2SFT` | Funded |
| Executor (settlement signer) | Stellar Testnet | `GBUFSRKHAEYKETRK4LAPLVODSNU4IDZKABF2WBEQJZK7QP7EYYNN3UH3` | Funded |
| Fee sponsor (passkey actions) | Stellar Testnet | `GCUUJNWXPDP2VGFQRHLG32YNI44GEALGATLQLH7ZDHKMQGCIS7RMFSJN` | Funded |
| CCTP mint relayer | Stellar Testnet | `GCBQMDCEICNDEVADJC2P7HYRVY2PNP47PF5GP44KXXGWTMO2FHKVMGBX` | Funded |
| Demo owner | Stellar Testnet | `GCLZLIMRLYDM56Q7KGQYA2ZVXNMH22PKUADAXCGIB4KKFBTCHW44UV6Y` | Funded |
| Demo recipient / x402 payTo | Stellar Testnet | `GDVIEIGDYPGXV74XRG2QCAF4NZJ6UQFNACY542PCROL4UGULOVBC6FO6` | Funded, USDC trustline |
| CCTP relayer / destination minter | Base Sepolia | `0x3610a353F24A5f6c48Ba8e2B86b594711f77726b` | Funded (~0.01 ETH + ~19.88 USDC); verified live |
| 1Shot fee collector | Base Sepolia | `0xE52FdaDb83C03Ab67D2d91f331bAb6251347e34a` | Used by 1Shot delegation |
| Direct relayer (Arbitrum Sepolia) | Arbitrum Sepolia | `0x3610a353F24A5f6c48Ba8e2B86b594711f77726b` | **Needs Arbitrum Sepolia ETH** only if direct Arbitrum mint is enabled |

**Manual faucet funding required for the verified production routes: none.** The Base Sepolia relayer and all Stellar signers are funded. The Arbitrum Sepolia balance is the only optional gap, and it only matters if you want to live-verify Arbitrum Sepolia outside 1Shot.

---

## 19. Bugs found and fixed during the build

| Issue | Root cause | Fix |
| --- | --- | --- |
| CCTP flow rejected a pasted EVM address as a recipient | Frontend policy editor and recipient validation only handled Stellar addresses; vault destination storage was added in V3. | Added cross-chain destination support, EVM address validation, one bare EVM address applying across CCTP EVM chains, and `destination_chain` on the agent API. |
| "Stellar could not simulate this transaction. Check the current vault state and USDC trustlines." | Recipient `GDHEBL6…` had no Circle Testnet USDC trustline. | Added explicit `RECIPIENT_TRUSTLINE_MISSING` / `RECIPIENT_NOT_FUNDED` codes and preflight checks; re-requested the payment via CCTP to an allowlisted EVM address. |
| Policy update reported an error and the CCTP destination did not appear | Legacy V1 vault `CDD4J…` silently ignored bridge destinations while advancing `policy_version`; reconciliation marked the operation `verification_failed`. | Reconcile stored policy version when on-chain version is newer and policy/destination match; block cross-chain edits on legacy vaults with `CCTP_VAULT_UPGRADE_REQUIRED`; new vaults always use V3; UI guides the owner to create a V3 replacement. |
| Agent `Idempotency-Key` header was ignored on some spend calls | Admission only read the body `idempotencyKey`. | Accept both the `Idempotency-Key` header and body field; verified replay and 409 conflict live. |
| CCTP destination previews repeated the same chain field | Earlier UI showed per-chain inputs; owner wanted one EVM address usable on every CCTP chain. | Policy stores one EVM address across CCTP EVM domains; the agent selects the destination chain at request time. |
| Arbitrum Sepolia support unclear | 1Shot does not support Arbitrum; direct relayer had no Arbitrum ETH. | Documented the exact limitation and the relayer address needing ETH; Base Sepolia remains the verified route. |
| Telegram bot returned no messages and had no command center | Webhook/pairing command surface was incomplete and commands were not registered. | Registered 11 commands with BotFather, added private-chat pairing, `/request` and status watching, and verified synthetic webhook delivery with HTTP 200. |
| Detached CCTP forwarding on Stellar | Vault burned USDC directly without forwarding the destination message cleanly. | Added CCTP forwarder contract and verified both Base→Stellar deposit and Stellar→Base withdrawal with real 0.1 USDC transfers. |
| Sponsored Stellar actions hit fee limits | Initial fee cap was too low for some passkey actions. | Raised the sponsored fee cap and extended the gateway runtime; added configurable `SPP_SPONSOR_FEE_LIMIT_STROOPS` and `SPP_CCTP_STELLAR_MINT_FEE_LIMIT_STROOPS`. |
| Confirmation polling failed on transient backend errors | Polling treated every non-200 response as terminal. | Kept polling through transient errors and added a regression test. |
| Ethereum CCTP domain 0 rejected | Vault destination validation treated domain 0 as unset/falsy. | Allow domain 0 explicitly; added regression test (`88e134b`). |
| Explorer lacked a public way to inspect outcomes | Request data lived only in the owner workspace. | Added `/scan` and public `/api/explorer/requests` with request-ID search, verdicts, paid flags, transaction links, and bridge state. |

---

## 20. Credits and license

- **Stellar Policy Pay** application, contracts, and frontend are MIT licensed.
- The GenLayer `AgentMandate` contract and backend payment worker adapt concepts and code from **AgentPay** under its original notice; see `contracts/genlayer/LICENSE` and `backend/LICENSE`.
- Built with Stellar Soroban SDK, Circle USDC/CCTP, Circle CCTP contracts, GenLayer StudioNet, 1Shot relayer API, MetaMask Smart Accounts / Delegation, Next.js, MongoDB Atlas, and Vercel.
- **Team:** solo builder **TS-mfon** ([github.com/TS-mfon](https://github.com/TS-mfon)).
