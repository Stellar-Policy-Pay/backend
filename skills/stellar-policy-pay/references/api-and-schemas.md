# MCP API and Schemas

All tools return structured content:

```json
{ "success": true, "data": { } }
```

or, on failure:

```json
{ "success": false, "error": { "code": "RECIPIENT_TRUSTLINE_MISSING", "message": "…", "httpStatus": 409 } }
```

The human-readable text content mirrors the structured payload. Treat `status`, IDs, hashes, and error codes as machine signals.

## Tools

### `agentpay_get_config`

No input.

Returns the public network configuration: `network`, `networkPassphrase`, `rpcUrl`, `usdcIssuer`, `usdcContract`, `executor`, and optional `fullOrbit` feature flags. Contains no secrets.

### `agentpay_get_vault`

No input.

Returns:

```json
{
  "vaultId": "C…", "treasuryId": "C…", "agentId": "C…",
  "name": "Research agent", "status": "active",
  "executor": "G…", "token": "C…",
  "balance": "10.00", "dailySpent": "0.00", "weeklySpent": "0.00", "totalSpent": "0.00",
  "policy": { "version": 1, "mandate": "…", "mandateHash": "0x…", "perPayment": "1.00",
    "daily": "2.00", "weekly": "5.00", "lifetime": "20.00", "validUntil": "2026-12-31T00:00:00.000Z",
    "recipients": ["G…"], "destinations": [
      { "domain": 6, "chain": "base-sepolia", "label": "Base Sepolia", "family": "evm", "address": "0x…" }
    ] },
  "synchronized": true,
  "keyBinding": { "type": "signed", "policyVersion": 1, "issuedAt": 1790000000, "expiresAt": 1792592000 }
}
```

`daily` and `dailySpent` are absent when the policy has no daily cap. `destinations` is the owner-approved cross-chain allowlist (V3 vaults). `synchronized: false` means the stored policy and on-chain policy differ; stop writes. `keyBinding.type` is `signed` for bound 30-day keys or `legacy` for older keys; check `expiresAt`.

### `agentpay_get_policy`

No input. Returns the `policy` object from `agentpay_get_vault`, without balance data. Use `destinations` to discover which cross-chain `chain`/`domain` and addresses the owner has allowlisted.

### `agentpay_get_balance`

No input. Returns `balance`, `balanceUnits`, `weeklySpent`, `weeklyCap`, `weeklyRemaining`, `perTransactionCap`, optional `dailySpent`, `policyVersion`, `readyToSpend`, and `blockers[]`.

### `agentpay_get_chains`

No input. Returns `{ "chains": [{ "domain": 6, "chain": "base-sepolia", "label": "Base Sepolia", "family": "evm", "spendEnabled": true }] }`. A chain is only usable for agent cross-chain spend when `spendEnabled` is true **and** the exact chain/address is in `agentpay_get_policy().destinations`. The server can expose the full CCTP registry while enabling only funded, configured spend routes.

### `agentpay_list_recipients`

No input. Returns the allowlisted Stellar G/C addresses as a string array. Allowlisting does not prove the recipient can hold USDC; run preflight. Non-Stellar destinations are listed separately in `agentpay_get_policy().destinations`.

### `agentpay_get_stats`

No input. Returns:

```json
{
  "vaultId": "C…",
  "totalRequests": 12,
  "byStatus": { "settled": 9, "rejected": 2, "failed": 1 },
  "settledCount": 9,
  "settledVolume": "4.50",
  "averageSettled": "0.50",
  "successRate": 75,
  "last30Days": { "requests": 4, "settledVolume": "1.20" },
  "latestRequestAt": "2026-12-16T00:00:00.000Z"
}
```

`successRate` is settled count divided by terminal requests, expressed as a percentage.

### `agentpay_check_payment`

Input:

```json
{ "recipient": "G… or C… or destination address", "amount": "0.01", "destination_chain": "base-sepolia" }
```

`amount` is whole USDC, positive, with at most seven fractional digits. `destination_chain` is optional; omit it (or use `stellar`) to pay on Stellar. It accepts a CCTP slug such as `base-sepolia` or a CCTP domain id. Aliases `destination_address`, `destination_chain_id`, and `destinationChainId` are also accepted.

Returns:

```json
{
  "ready": true,
  "recipient": "G…",
  "amount": "0.01",
  "amountUnits": "100000",
  "allowlisted": true,
  "recipientReady": true,
  "balance": "10.00",
  "perPaymentRemaining": "0.99",
  "policyVersion": 1,
  "destination": { "domain": 6, "chain": "base-sepolia", "label": "Base Sepolia", "family": "evm", "address": "0x…" },
  "destinationChain": "base-sepolia",
  "destinationLabel": "Base Sepolia",
  "issues": []
}
```

When `ready` is false, `issues` contains codes such as `RECIPIENT_DENIED`, `DESTINATION_DENIED`, `CCTP_VAULT_UPGRADE_REQUIRED`, `CCTP_ROUTE_UNAVAILABLE`, `CCTP_PRECISION`, `RECIPIENT_NOT_FUNDED`, `RECIPIENT_TRUSTLINE_MISSING`, `PAYMENT_LIMIT`, `DAILY_BUDGET`, `WEEKLY_BUDGET`, `LIFETIME_BUDGET`, or `INSUFFICIENT_FUNDS`. No funds move.

### `agentpay_request_payment`

Input:

```json
{
  "recipient": "G… or C…",
  "amount": "0.01",
  "service": "Spotify",
  "purpose": "Monthly subscription within the entertainment mandate",
  "evidence": "Optional supporting text",
  "idempotencyKey": "spotify-2026-12-16-001",
  "destination_chain": "base-sepolia"
}
```

Constraints:

- `recipient` (or alias `destination_address`/`destinationAddress`): Stellar G/C when `destination_chain` is omitted or `stellar`; otherwise the address format required by that CCTP family (EVM 20-byte hex, Solana base58 token account, Sui/Aptos/Starknet hex).
- `destination_chain` (or aliases `destination_chain_id`/`destinationChainId`): optional chain slug or CCTP domain. Cross-chain requests require a V3 vault, an allowlisted destination, and an enabled route; amounts must have at most six decimal places.
- `service` (or alias `category`) and `purpose` (or alias `justification`): trimmed, 1–2000 characters.
- `evidence`: optional, at most 10,000 characters. It is shared with GenLayer; redact secrets and personal data.
- `idempotencyKey`: 1–128 characters. Persist it with the exact payload.
- Canonical context must stay under 12,000 UTF-8 bytes.

Returns the payment record with `id`, `status`, `amount`, `amountUnits`, `createdAt`, and `expiresAt`. A newly queued request returns HTTP `202` with `Retry-After: 10`; policy review and settlement continue asynchronously. A replay of a finalized request can return `200`. Repeating the same idempotency key with the same payload returns the existing record without submitting another payment; reusing the key with changed payment details, destination, or evidence returns `409 IDEMPOTENCY_CONFLICT`. The request ID is derived from the policy, API key, and idempotency key.

This tool is destructive and irreversible once settlement occurs.

### `agentpay_payment_status`

Input:

```json
{ "id": "0x<64 hex characters>" }
```

Returns the full payment record. `reason` is included when the backend stores one. Never treat a transaction hash alone as settlement proof; wait for `status: "settled"` or reconcile the receipt.

Important fields for cross-chain requests: `route` (`sourceDomain`, `sourceChain`, `destinationDomain`, `destinationChain`, `destinationLabel`, `destinationFamily`), `destinationChain`, `destinationLabel`, `destinationAddress`, `mintRecipient`, `sourceExplorerUrl`, `destinationExplorerUrl`, and `bridge` (`status`, `transferId`, `sourceTransactionHash`, `destinationTransactionHash`, `amountUnits`, `maxFeeUnits`, optional `netAmountUnits` and `error`). While bridging, status can be `bridging` or `awaiting_settlement`; do not resubmit while either is active.

### `agentpay_recover_payment`

Input:

```json
{ "idempotencyKey": "spotify-2026-12-16-001" }
```

Returns the existing payment record for that key. Use this after a timeout or lost response before any retry.

### `agentpay_explorer_search`

Input: `{ "limit": 25, "query": "Spotify" }` (`limit` 1–100; `query` optional, up to 128 characters).

Returns recent public explorer records, newest first, with request ID, verdict/denial code, paid state, route, and transaction explorer links. Public explorer responses intentionally omit policy caps and recipient allowlists.

### `agentpay_explorer_request`

Input: `{ "id": "0x<64 hex characters>" }`.

Returns one public explorer record by request ID, including verdict, paid/denial state, source and destination transaction hashes/explorer URLs, and bridge status.

### `agentpay_payment_history`

Input:

```json
{ "limit": 20 }
```

`limit` is an integer from 1 to 100. Returns newest-first payment records. There is no cursor or idempotency-key search.

### `agentpay_explain_error`

Input:

```json
{ "code": "RECIPIENT_TRUSTLINE_MISSING" }
```

Returns `{ code, status, meaning, recovery }`.

### `agentpay_get_error_catalog`

No input. Returns the complete map of error code to `{ status, meaning, recovery }`.

## Resources

| URI | Contents |
| --- | --- |
| `agentpay://config` | Public network and feature configuration |
| `agentpay://vault/profile` | Vault identity, balance, spend totals, policy sync |
| `agentpay://vault/policy` | Authoritative policy summary |
| `agentpay://vault/balance` | Spendable balance, weekly remaining, per-transaction cap, blockers |
| `agentpay://vault/stats` | Aggregate request and settlement statistics |
| `agentpay://chains` | CCTP testnet registry and live `spendEnabled` flags |
| `agentpay://payments/{id}` | One payment record by 32-byte hex ID |
| `agentpay://errors` | Complete error catalog |
| `agentpay://schema` | Registered tools, resources, and prompt names |

## Prompts

| Prompt | Arguments | Purpose |
| --- | --- | --- |
| `pay_invoice` | `recipient`, `amount`, `service`, `purpose`, optional `destination_chain`, `evidence` | Preflight → submit once → poll to terminal state |
| `reconcile_payment` | `payment_id`, optional `idempotency_key` | Determine whether an uncertain request moved funds |
| `review_spending` | none | Summarize authority, balance, and outcomes |
| `explain_failure` | `code` | Translate an error into a safe recovery plan |

## REST equivalents

The MCP server calls these hosted endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/config` | Public config |
| `GET` | `/api/chains` | Public CCTP chain registry with spend readiness |
| `GET` | `/api/explorer/requests` | Public explorer list (`limit`, `q`) |
| `GET` | `/api/explorer/requests/:id` | Public explorer record by request ID |
| `GET` | `/api/v1/chains` | Authenticated supported chains and spend readiness |
| `GET` | `/api/v1/profile` | Vault profile and policy |
| `GET` | `/api/v1/policy` | Safe policy summary (no caps/allowlist) |
| `GET` | `/api/v1/balance` | Balance, weekly availability, per-transaction cap, blockers |
| `GET` | `/api/v1/stats` | Vault statistics |
| `POST` | `/api/v1/payments/preflight` | Dry-run checks |
| `POST` | `/api/v1/spend` (alias `/api/v1/payments`) | Submit a Stellar or cross-chain payment |
| `GET` | `/api/v1/payments/:id` | Payment status |
| `GET` | `/api/v1/payments?limit=N` (alias `/api/v1/requests`) | Payment history (1–100) |
| `POST` | `/api/v1/requests/recover` | Recover by `idempotencyKey` |

Authentication is `Authorization: Bearer <spp_…>` for every `/api/v1/*` route. The public config and health routes do not require a key. The frontend origin proxy (`https://stellar-policy-pay.vercel.app/api/...`) uses the same contract, but direct API access is preferred for agents.

Rate limits: `POST /api/v1/spend` allows 60 requests per minute per key and 180 per minute per agent vault. A `429` includes `Retry-After`. A `401` includes `WWW-Authenticate: Bearer`. All errors use the `{ success: false, error: { code, message, requestId } }` envelope.

## Units and hashes

- USDC display amount: decimal string, up to seven fractional digits. `0.01` = 100,000 base units on Stellar.
- `amountUnits`: integer string in 7-decimal Stellar units.
- Payment ID: `0x` + 64 lowercase hex characters.
- GenLayer hash: `0x` + 64 lowercase hex characters.
- Stellar transaction hash: 64 hexadecimal characters without `0x`.
- CCTP Base transaction hash: 32-byte hex, normally rendered with `0x`.
- CCTP amounts use six decimals on the destination wire; Stellar uses seven. Use at most six fractional digits for cross-chain requests and never pass stroops or base units to the MCP tools.
