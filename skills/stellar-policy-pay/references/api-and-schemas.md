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
    "recipients": ["G…"] },
  "synchronized": true
}
```

`daily` and `dailySpent` are absent when the policy has no daily cap. `synchronized: false` means the stored policy and on-chain policy differ; stop writes.

### `agentpay_get_policy`

No input. Returns the `policy` object from `agentpay_get_vault`, without balance data.

### `agentpay_list_recipients`

No input. Returns the allowlisted Stellar addresses as a string array. Allowlisting does not prove the recipient can hold USDC; run preflight.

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
{ "recipient": "G… or C…", "amount": "0.01" }
```

`amount` is whole USDC, positive, with at most seven fractional digits.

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
  "issues": []
}
```

When `ready` is false, `issues` contains codes such as `RECIPIENT_DENIED`, `RECIPIENT_NOT_FUNDED`, `RECIPIENT_TRUSTLINE_MISSING`, `PAYMENT_LIMIT`, `DAILY_BUDGET`, `WEEKLY_BUDGET`, `LIFETIME_BUDGET`, or `INSUFFICIENT_FUNDS`. No funds move.

### `agentpay_request_payment`

Input:

```json
{
  "recipient": "G… or C…",
  "amount": "0.01",
  "service": "Spotify",
  "purpose": "Monthly subscription within the entertainment mandate",
  "evidence": "Optional supporting text",
  "idempotencyKey": "spotify-2026-12-16-001"
}
```

Constraints:

- `service` and `purpose`: trimmed, 1–2000 characters.
- `evidence`: optional, at most 10,000 characters. It is shared with GenLayer; redact secrets and personal data.
- `idempotencyKey`: 1–128 characters. Persist it with the exact payload.
- Canonical context must stay under 12,000 UTF-8 bytes.

Returns the payment record with `id`, `status`, `amount`, `amountUnits`, `createdAt`, and `expiresAt`. The HTTP status is `202`; policy review and settlement continue asynchronously.

This tool is destructive and irreversible once settlement occurs.

### `agentpay_payment_status`

Input:

```json
{ "id": "0x<64 hex characters>" }
```

Returns the full payment record. `reason` is included when the backend stores one. Never treat a transaction hash alone as settlement proof; wait for `status: "settled"` or reconcile the receipt.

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
| `agentpay://vault/stats` | Aggregate request and settlement statistics |
| `agentpay://payments/{id}` | One payment record by 32-byte hex ID |
| `agentpay://errors` | Complete error catalog |
| `agentpay://schema` | Registered tools, resources, and prompt names |

## Prompts

| Prompt | Arguments | Purpose |
| --- | --- | --- |
| `pay_invoice` | `recipient`, `amount`, `service`, `purpose`, optional `evidence` | Preflight → submit once → poll to terminal state |
| `reconcile_payment` | `payment_id`, optional `idempotency_key` | Determine whether an uncertain request moved funds |
| `review_spending` | none | Summarize authority, balance, and outcomes |
| `explain_failure` | `code` | Translate an error into a safe recovery plan |

## REST equivalents

The MCP server calls these hosted endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/config` | Public config |
| `GET` | `/api/v1/profile` | Vault profile and policy |
| `GET` | `/api/v1/stats` | Vault statistics |
| `POST` | `/api/v1/payments/preflight` | Dry-run checks |
| `POST` | `/api/v1/payments` | Submit a payment |
| `GET` | `/api/v1/payments/:id` | Payment status |
| `GET` | `/api/v1/payments?limit=N` | Payment history |

Authentication is `Authorization: Bearer <spp_…>` for every `/api/v1/*` route. The public config and health routes do not require a key. The frontend origin proxy (`https://stellar-policy-pay.vercel.app/api/...`) uses the same contract, but direct API access is preferred for agents.

## Units and hashes

- USDC display amount: decimal string, up to seven fractional digits. `0.01` = 100,000 base units on Stellar.
- `amountUnits`: integer string in 7-decimal Stellar units.
- Payment ID: `0x` + 64 lowercase hex characters.
- GenLayer hash: `0x` + 64 lowercase hex characters.
- Stellar transaction hash: 64 hexadecimal characters without `0x`.
- CCTP Base transaction hash: 32-byte hex, normally rendered with `0x`.
