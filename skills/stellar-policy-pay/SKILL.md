---
name: stellar-policy-pay
description: Use when an AI agent must submit, monitor, reconcile, or explain a USDC payment governed by a Stellar Policy Pay vault. Triggers include paying an allowlisted merchant or invoice, checking a vault policy or balance, recovering an uncertain payment, reading request statistics, and translating Stellar Policy Pay error codes. Do not use for owner-only policy changes, vault funding/withdrawals, API-key rotation, passkey signing, or Circle CCTP transfers; direct the owner to the workspace for those actions.
---

# Stellar Policy Pay Agent Skill

Stellar Policy Pay puts a signed spending policy between an agent request and a Stellar USDC transfer. The agent never holds the treasury key. It submits a payment intent with a vault-scoped API key; GenLayer reviews the intent against the mandate, and the Soroban vault enforces limits before the executor settles Circle USDC on Stellar Testnet.

## Mental model

Entities:

- **Owner**: the wallet or passkey smart account that creates the vault, funds it, sets the policy, and issues/rotates API keys.
- **Vault**: a Soroban contract holding USDC. Its address is both `vaultId`, `treasuryId`, and `agentId` in API responses.
- **Agent key**: a `spp_…` bearer credential bound to exactly one vault. It can request and read payments; it cannot change policy, move funds directly, or issue keys.
- **Policy**: mandate text plus per-payment, optional daily, weekly, lifetime, expiry, and recipient allowlist. The on-chain version is authoritative.
- **Payment request**: canonical intent with recipient, amount, service, purpose, evidence, policy version, and idempotency key.
- **Settlement**: an executor-signed Soroban `pay` call; success is proven by a Stellar transaction hash and contract event.

State lifecycle:

```text
queued → evaluating → awaiting_finality → approved → executing → settled
                                      ↘ rejected
                                      ↘ needs_information
                                      ↘ expired
approved/executing → failed / verification_failed
```

`status` is the source of truth. `decision` is the GenLayer verdict. `transactionHash` may exist before a receipt is verified, so never infer success from a hash alone.

## Start every session

1. Call `agentpay_get_config` once and confirm `network` is `stellar:testnet`.
2. Call `agentpay_get_vault` to check status, balance, spend totals, and `synchronized`.
3. Call `agentpay_get_policy` to read limits, expiry, and allowlisted recipients.
4. Call `agentpay_get_stats` when the user asks whether the agent is healthy or near a budget.

If `synchronized` is false, stop writes. The owner must reconcile the on-chain policy in the workspace first.

## Canonical workflow: pay an invoice

1. Confirm the recipient is allowlisted with `agentpay_list_recipients`.
2. Run `agentpay_check_payment` with the exact recipient and USDC amount. This is a dry run: it checks allowlisting, account existence, Circle USDC trustline, policy budgets, and vault balance. No funds move.
3. If `ready` is false, explain every `issues[].code` and `issues[].message`. Do not submit.
4. Persist one stable idempotency key and the exact JSON payload before writing.
5. Call `agentpay_request_payment` exactly once. Use whole USDC units (`0.01` means 0.01 USDC), never stroops.
6. Save `data.id` and poll `agentpay_payment_status` with a delay. Keep polling while the status is `queued`, `evaluating`, `awaiting_finality`, `approved`, `executing`, or `awaiting_settlement`.
7. On `settled`, report the amount, recipient, service, GenLayer hash, and Stellar transaction hash.
8. On `needs_information`, ask the user for the missing evidence. Submit a revised request with a **new** idempotency key only after the old request is terminal.
9. On `rejected`, quote the reason and stop. Do not rephrase the purpose to bypass the mandate.

## Canonical workflow: uncertain result or timeout

1. Call `agentpay_payment_status` for the original ID.
2. If the ID is lost, call `agentpay_payment_history` and find the record by service, amount, and time. There is no idempotency-key search endpoint.
3. If status is pending, continue polling. A timeout does not prove failure.
4. If status is `failed` or `verification_failed`, read `reason` and `transactionHash`. Explain the failure. Do not retry until the receipt is reconciled.
5. If the original payload must be retried, reuse the **exact** payload and idempotency key. A changed payload returns `IDEMPOTENCY_CONFLICT`; a new key risks a double payment.

## Canonical workflow: diagnose an error

1. Call `agentpay_explain_error` with the uppercase code returned by the API or tool.
2. Follow the `recovery` field. For write failures, read the original payment status first.
3. Use `agentpay://errors` or `agentpay_get_error_catalog` when planning ahead.

Core error matrix:

| Code | Meaning | Correct action |
| --- | --- | --- |
| `INVALID_API_KEY` | Key is malformed, rotated, or revoked | Ask the owner to issue a new vault key |
| `RECIPIENT_DENIED` | Recipient is outside the allowlist | Ask the owner to update policy; do not work around it |
| `RECIPIENT_NOT_FUNDED` | Stellar G-account does not exist | Fund with testnet XLM, then add USDC trustline |
| `RECIPIENT_TRUSTLINE_MISSING` | Recipient cannot hold Circle USDC | Recipient adds a USDC trustline, then preflight again |
| `PAYMENT_LIMIT` | Above per-payment cap | Lower the amount or ask for a policy upgrade |
| `DAILY_BUDGET` / `WEEKLY_BUDGET` / `LIFETIME_BUDGET` | Budget exhausted | Wait for the window or ask for a policy upgrade |
| `INSUFFICIENT_FUNDS` | Vault USDC is too low after reservations | Owner funds the vault |
| `POLICY_EXPIRED` | Mandate expired | Owner publishes a new policy |
| `POLICY_CHANGED` | On-chain policy changed | Re-read policy and resubmit a fresh request |
| `VAULT_INACTIVE` | Vault paused or revoked | Owner resumes/reactivates |
| `IDEMPOTENCY_CONFLICT` | Key reused with another payload | Retrieve the original request; never mint a new key to guess |
| `REQUEST_TIMEOUT` | API deadline hit; outcome unknown | Read status before any retry |
| `RATE_LIMITED` | Too many calls | Wait 60 seconds, then retry |
| `STELLAR_SIMULATION_FAILED` | Chain simulation rejected the payout | Check recipient trustline, vault state, and balance |
| `CCTP_*` | Cross-chain transfer problem | Owner/workspace action; agents cannot initiate CCTP |

The complete catalog is in `references/error-codes.md`.

## Invariants and footguns

- **Amounts are whole USDC**, not stroops. The API accepts a positive decimal string with at most seven fractional digits. `1` = 1 USDC.
- **Preflight first.** A payment can pass policy review and still fail because the recipient cannot hold USDC.
- **One idempotency key per intent.** Store it with the payload. Never use a new key to test whether a prior payment happened.
- **Do not retry writes blindly.** A timeout, 503, or dropped connection does not establish failure. Read status first.
- **Do not bypass the mandate.** Rephrasing service/purpose to get a different verdict is a policy violation.
- **Do not expose the API key.** Put it only in the MCP host's private `env`; never in prompts, logs, browser code, or committed files.
- **Owner-only actions**: policy edits, funding, withdrawals, key rotation, pause/revoke, passkey signing, and CCTP bridge transfers are not available through the agent API key or this MCP server.
- **CCTP caveat**: only Base Sepolia ↔ Stellar Testnet is currently verified in production (deposit `6-27` and withdrawal `27-6`). Do not claim other directions are live.
- **Rate limits**: the hosted API allows 120 agent-vault calls per minute; the MCP client also enforces 60 local calls per minute.
- **Health**: `GET https://stellar-policy-pay-api.vercel.app/healthz`.

## MCP configuration

Use the stdio server built from this repository:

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

Copy-ready variants are in `mcp/mcp.json`, `mcp/claude_desktop_config.json`, and `mcp/codex-config.toml`.

## Progressive disclosure

- `references/api-and-schemas.md` — every MCP tool, resource, prompt, payload shape, and response field.
- `references/workflows-and-examples.md` — end-to-end traces, including failure recovery.
- `references/error-codes.md` — complete error catalog grouped by recovery domain.
- `references/workspace-and-cctp.md` — owner-only workspace sections, CCTP constraints, and Telegram commands.

Do not invoke this skill for general Stellar development, wallet custody, token issuance, or owner transaction signing. Those are outside the protocol boundary.
