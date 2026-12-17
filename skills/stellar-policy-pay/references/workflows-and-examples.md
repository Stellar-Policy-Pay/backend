# End-to-End Agent Workflows

## 1. Pay a Spotify invoice successfully

User intent: “Pay 0.01 USDC to this allowlisted merchant for Spotify today.”

```text
agentpay_get_config
agentpay_get_vault
agentpay_get_policy
agentpay_get_balance
agentpay_list_recipients
agentpay_check_payment { recipient, amount: "0.01" }
agentpay_request_payment {
  recipient,
  amount: "0.01",
  service: "Spotify",
  purpose: "Spotify subscription payment for today",
  evidence: "Owner-approved live verification",
  idempotencyKey: "spotify-2026-12-16-001"
}
agentpay_payment_status { id }   // repeat every 5–10 seconds
```

Expected terminal result: `status: "settled"`, a `genlayerHash`, and a 64-character Stellar `transactionHash`. Report all three.

If `agentpay_check_payment` returns `RECIPIENT_TRUSTLINE_MISSING`, stop before submission. Tell the owner:

> The merchant address exists but cannot hold Circle USDC. Add a USDC trustline for issuer `GBBD47IF6…` and then rerun preflight.

If the recipient does not exist, the code is `RECIPIENT_NOT_FUNDED`: fund it with testnet XLM, add the trustline, then retry.

## 2. Policy rejection

```text
agentpay_request_payment → status: rejected
agentpay_explain_error { code: "RECIPIENT_DENIED" }   // or read reason
```

Explain the mandate and stop. Do not rewrite the purpose to obtain a different verdict. A genuine change requires the owner to publish a new policy in the workspace.

## 3. Unknown outcome after a timeout

The MCP call raises `REQUEST_TIMEOUT`.

```text
agentpay_recover_payment { idempotencyKey: "spotify-2026-12-16-001" }
agentpay_payment_history { limit: 20 }
agentpay_payment_status { id: "<original id if recovered>" }
```

If pending, keep polling. If `settled`, do not resubmit. If the original ID is lost, recover by the original idempotency key; if the key is also lost, inspect history. Reusing the exact payload/key is safe because the server derives the ID from the policy, key, and idempotency key. Reusing a key with changed payment details, destination, or evidence returns `409 IDEMPOTENCY_CONFLICT`.

Never do this:

```text
agentpay_request_payment { ...same facts..., idempotencyKey: "retry-2" }
```

That can double-pay.

## 4. Failed settlement with a transaction hash

```text
agentpay_payment_status → status: failed | verification_failed, transactionHash: …
agentpay_explain_error { code: "STELLAR_SIMULATION_FAILED" }
```

The receipt may show an on-chain attempt even though the vault did not settle. Do not resubmit until the failure is understood. If the hash exists, report it to the owner for reconciliation.

## 5. Budget planning

```text
agentpay_get_vault
agentpay_get_policy
agentpay_get_stats
agentpay_check_payment { recipient, amount }
```

Compute remaining authority from `limit - spent - current request`. Do not assume that a successful past payment leaves the same budget; daily and weekly windows roll over independently.

## 6. Policy upgrade conversation

The agent cannot upgrade a policy with a vault key. If the user needs a higher limit, a new recipient, or a later expiry:

1. Explain which policy field blocks the request.
2. Ask the owner to edit the policy in the workspace and sign the new version.
3. Wait for the policy version to increase.
4. Re-run `agentpay_get_policy` and `agentpay_check_payment`.
5. Submit with a new idempotency key only if this is a genuinely new intent.

## 7. Multi-recipient batch

Process each recipient as a separate intent with its own key and its own preflight. Do not parallelize writes if a shared daily/weekly budget could be over-committed; preflight is a snapshot, and the vault enforces reservations at submission time.

## 8. Pay a cross-chain destination (agent CCTP payout)

Use this when the user asks to pay an allowlisted EVM, Solana, Sui, Aptos, or Starknet destination. The funds stay in the Stellar vault until approval and are then burned via `bridge_pay`, attested by Circle, and minted on the destination chain (using the configured 1Shot gasless relayer where supported).

```text
agentpay_get_policy
agentpay_get_chains
agentpay_get_balance
agentpay_check_payment { recipient: "0x…", destination_chain: "base-sepolia", amount: "0.02" }
agentpay_request_payment {
  recipient: "0x…",
  destination_chain: "base-sepolia",
  amount: "0.02",
  service: "Contractor payout",
  purpose: "Pay the approved contractor on Base Sepolia",
  idempotencyKey: "contractor-2026-12-17-001"
}
agentpay_payment_status { id }   // repeat every 10–15 seconds while bridging
```

Preflight and submission checks:

1. The vault must be V3. A V1/V2 vault returns `CCTP_VAULT_UPGRADE_REQUIRED`; the owner must create a new V3 vault.
2. `agentpay_get_chains` must return the destination chain with `spendEnabled: true`.
3. `agentpay_get_policy().destinations` must contain the exact chain/domain and address. Cross-chain destinations are **not** in the Stellar `recipients` list.
4. The amount may have at most six decimal places; otherwise the API returns `CCTP_PRECISION`.
5. Wait for `status: "settled"` and `bridge.status: "complete"`. Report `bridge.sourceTransactionHash`, `bridge.destinationTransactionHash`, and both explorer URLs. A source burn hash alone is not proof of destination delivery.

If `CCTP_ROUTE_UNAVAILABLE`, tell the user which chains are currently `spendEnabled` and do not invent availability. If `CCTP_1SHOT_INSUFFICIENT_FEE`, the operator must fund the EVM relayer with USDC on that destination chain; do not ask the agent to send a second burn. If attestation or relaying is still pending, keep polling the same request ID.

## 9. Telegram owner commands

The bot command menu is registered through Telegram `setMyCommands`:

```text
/start   link this chat or show the vault
/vault   balances
/policy  active spending policy
/history recent agent and bridge activity
/stats   request and settlement statistics
/activity recent activity
/request create a governed spend request
/status  poll one request by ID
/requests list recent requests
/balance show spendable balance and blockers
/help    all commands
```

The Telegram bot is an alternate agent/owner channel: a linked private chat can submit `/request` and poll `/status`, `/requests`, and `/balance` without exposing the API key. `/request` accepts `service amount recipient [chain] [purpose]` or `service | amount | recipient | [chain] | [purpose]`; use a `chain:address` recipient or the `chain` argument for a cross-chain payout. The command menu is registered through Telegram `setMyCommands` so all commands appear before the user types `/`. The agent should not attempt to operate the Telegram bot through MCP; the workspace is the owner-only control surface.
