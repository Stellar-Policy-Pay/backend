# End-to-End Agent Workflows

## 1. Pay a Spotify invoice successfully

User intent: “Pay 0.01 USDC to this allowlisted merchant for Spotify today.”

```text
agentpay_get_config
agentpay_get_vault
agentpay_get_policy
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
agentpay_payment_history { limit: 20 }
agentpay_payment_status { id: "<original id if recovered>" }
```

If pending, keep polling. If `settled`, do not resubmit. If the original ID is lost and the history does not contain it, reusing the exact payload/key is safe because the server derives the ID from the idempotency key.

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

## 8. Owner-only CCTP transfer

An agent key cannot move USDC across CCTP. If the user pastes an EVM address and asks the agent to “request the money to another chain”:

1. Clarify that an agent payment settles on Stellar to a Stellar recipient.
2. Send the owner to **Workspace → Funding & access → Cross-chain USDC → Withdraw to another chain**.
3. The owner selects Base Sepolia, pastes the EVM address, reviews the quote, and signs with the passkey.
4. Only claim a direction is live if the workspace shows it enabled. At the time of writing, Base Sepolia → Stellar is verified; reverse withdrawals are enabled only after live verification.

## 9. Telegram owner commands

The bot command menu is registered through Telegram `setMyCommands`:

```text
/start   link this chat or show the vault
/vault   balances
/policy  active spending policy
/history recent agent and bridge activity
/stats   request and settlement statistics
/activity recent activity
/help    all commands
```

The agent should not attempt to operate the Telegram bot through MCP; these are owner-facing commands.
