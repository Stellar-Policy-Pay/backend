# Error catalog

Every documented API, MCP, Stellar, and CCTP error code. Codes are stable identifiers; messages may change. Always branch on `code`, never on the human-readable message.

Use `agentpay_explain_error` or `GET` responses to confirm the live status. The `HTTP` column is the expected status for the same failure returned by the REST API.

| Code | HTTP | Meaning | Recovery |
| --- | --- | --- | --- |
| `ACCOUNT_VERIFICATION_FAILED` | 409 | The passkey smart account could not be verified on-chain. | Retry sign-in after the deployment confirms; do not create a duplicate credential. |
| `ADDITIONAL_AUTH_REQUIRED` | 409 | The operation needs an owner authorization entry. | Use the owner/passkey signing flow; an executor key alone cannot authorize this action. |
| `APPROVAL_MISSING` | 409 | Settlement needs a finalized approval that is not available yet. | Poll the same payment ID. Do not create a second payment. |
| `BODY_TOO_LARGE` | 413 | The request exceeds the 144 KB API limit. | Shorten evidence or split the request. Never truncate a payment amount or recipient. |
| `BRIDGE_REQUIRES_PASSKEY` | 409 | Cross-chain transfers require a passkey vault. | Use a passkey vault or ask the owner to create one. |
| `BRIDGE_TRANSFER_NOT_FOUND` | 404 | The bridge transfer does not belong to this vault. | List transfers for the vault and use a returned transfer ID. |
| `CCTP_DUPLICATE_NONCE` | 409 | This Circle burn nonce is already tracked. | Use the existing transfer record; do not create a second record for the same burn. |
| `CCTP_INVALID_ADDRESS` | 400 | The address is invalid for the selected chain family. | Use the exact address format for the destination chain. |
| `CCTP_INVALID_AMOUNT` | 400 | The CCTP amount is zero or outside the supported range. | Use a positive amount within the route limits. |
| `CCTP_INVALID_FEE` | 400 | The CCTP fee is invalid or exceeds the transfer amount. | Request a fresh quote from the API. |
| `CCTP_IRIS_UNAVAILABLE` | 503 | Circle attestation service is unavailable. | Keep the transfer pending and retry polling; do not burn a second transfer. |
| `CCTP_MINT_REJECTED` | 409 | The destination mint reverted. | Reconcile the destination transaction and destination recipient before retrying. |
| `CCTP_PRECISION` | 400 | CCTP amounts allow at most six decimal places. | Round the amount to six decimals and request a fresh quote. |
| `CCTP_QUOTE_EXPIRED` | 409 | The bridge quote or signing window expired. | Request a fresh transfer quote and sign it before the deadline. |
| `CCTP_RELAY_JOURNAL_UNAVAILABLE` | 503 | The destination mint journal could not be persisted. | Retry after a short backoff. The source burn remains tracked. |
| `CCTP_RELAY_RETRY_UNAVAILABLE` | 503 | The relayer cannot rebroadcast the saved mint. | Operator action: reconcile the destination transaction before retrying. |
| `CCTP_RELAYER_UNAVAILABLE` | 503 | No destination relayer is configured for this route. | Choose a supported destination or wait for operator configuration. |
| `CCTP_ROUTE_UNAVAILABLE` | 409 | The requested CCTP direction is disabled or unverified. | Use a verified direction. Do not assume every registry route is enabled. |
| `CCTP_USE_PASSKEY` | 409 | Withdrawals must be approved with the passkey flow. | Sign the prepared withdrawal in the workspace; do not use the deposit tracking endpoint. |
| `CCTP_WRONG_NETWORK` | 409 | A relayer is pointed at the wrong chain or network. | Operator action: correct the relayer RPC/network configuration. |
| `CONFIGURATION_REQUIRED` | 500 | The MCP client is missing a valid base URL or vault key. | Set AGENTPAY_BASE_URL to the HTTPS app origin and AGENTPAY_API_KEY to a vault key. |
| `DAILY_BUDGET` | 409 | The amount exceeds the remaining daily budget. | Wait for the next UTC day or ask the owner to raise the daily cap. |
| `EXECUTOR_CHANGED` | 409 | The vault executor no longer matches the settlement signer. | Stop. The operator must rotate or reconcile the executor before payments can settle. |
| `GOVERNANCE_POLICY_MISMATCH` | 409 | The GenLayer decision references a different policy or request. | Stop. The operator must reconcile the governance record. |
| `IDEMPOTENCY_CONFLICT` | 409 | The idempotency key was already used with a different payload. | Retrieve the original payment. Reuse its exact payload and key; never mint a new key to guess. |
| `INSUFFICIENT_FUNDS` | 409 | The vault does not have enough available USDC after reservations. | Ask the owner to fund the vault or wait for pending payments to resolve. |
| `INVALID_API_KEY` | 401 | The vault API key is missing, malformed, rotated, or revoked. | Ask the owner to issue or rotate the vault key, then update the agent secret. |
| `INVALID_GOVERNANCE_RECORD` | 503 | GenLayer returned malformed decision data. | Retry the same payment; the worker will re-read the governance record. |
| `INVALID_INPUT` | 400 | A field is missing or malformed. | Correct the named field and resubmit. Do not guess units or address formats. |
| `INVALID_JSON` | 400 | The request body is not valid UTF-8 JSON. | Send an application/json body produced by a JSON serializer. |
| `INVALID_OWNER_AUTH` | 400 | The passkey authorization entry is malformed or out of scope. | Re-run the workspace signing flow and submit the returned auth entry unchanged. |
| `INVALID_OWNER_SIGNATURE` | 400 | The owner signature does not match the prepared transaction. | Sign with the owner wallet or passkey that controls the vault. |
| `INVALID_PASSKEY` | 400 | The passkey assertion did not validate. | Use the passkey registered for this origin and sign the server challenge unchanged. |
| `INVALID_REQUEST` | 400 | The local MCP tool input is malformed. | Correct the parameter types and retry the same tool call. |
| `INVALID_RESPONSE` | 502 | The API returned a payload that did not match the expected schema. | Do not act on the response. Retry the read; if it persists, contact the operator. |
| `INVALID_SIGNED_XDR` | 400 | The submitted signed transaction is invalid. | Re-sign the exact prepared transaction envelope. |
| `JSON_REQUIRED` | 415 | The request did not declare an application/json body. | Set Content-Type: application/json and include a body. |
| `LIFETIME_BUDGET` | 409 | The amount exceeds the remaining lifetime authority. | Ask the owner to publish a new mandate with a larger lifetime cap. |
| `NETWORK_UNAVAILABLE` | 503 | The MCP server could not reach Stellar Policy Pay. | Check connectivity, then retrieve status before retrying a write. |
| `NOT_FOUND` | 404 | The API route does not exist. | Check the route against the API reference. Do not invent endpoints. |
| `OWNER_TRANSACTION_FAILED` | 409 | The owner transaction did not confirm. | Prepare a new operation after checking the vault state. |
| `OWNER_TRANSACTION_PENDING` | 409 | A previous owner transaction is still pending. | Poll the existing operation; do not prepare a duplicate. |
| `OWNER_VERIFICATION_FAILED` | 409 | The transaction receipt does not prove the requested owner action. | Stop and reconcile on-chain state before trying again. |
| `PASSKEY_UNAVAILABLE` | 503 | Passkey smart-account support is not configured. | Use the owner wallet flow or ask the operator to enable passkey sponsorship. |
| `PAYMENT_LIMIT` | 409 | The amount exceeds the per-payment limit. | Lower the amount or ask the owner to raise the limit in a new policy. |
| `PAYMENT_NOT_FOUND` | 404 | No payment with that ID belongs to this vault. | Read payment history and use the returned ID. |
| `PAYMENT_RECEIPT_MISMATCH` | 409 | The receipt does not prove this payment. | Stop and ask the owner or operator to reconcile the transaction manually. |
| `PAYMENT_RECEIPT_PENDING` | 409 | The Stellar receipt is not visible yet. | Wait for confirmation and retry the receipt read with the same hash. |
| `POLICY_CHANGED` | 409 | The on-chain policy changed after the request was prepared. | Read the current policy, confirm the intent with the owner, then submit a fresh request. |
| `POLICY_EXPIRED` | 409 | The spending mandate expired. | Ask the owner to publish a new policy with a future expiry. |
| `PREPARATION_EXPIRED` | 409 | The prepared transaction signing window expired. | Prepare and sign a fresh operation. |
| `RATE_LIMITED` | 429 | The per-client or per-vault rate limit was reached. | Wait at least 60 seconds, then retry the same idempotent request. |
| `RECIPIENT_CHECK_UNAVAILABLE` | 503 | Stellar Horizon could not confirm recipient readiness. | Retry the preflight or submission after a short backoff. |
| `RECIPIENT_DENIED` | 409 | The recipient is not in the mandate allowlist. | Ask the owner to add the recipient and publish a new policy version. |
| `RECIPIENT_NOT_AUTHORIZED` | 409 | The recipient trustline exists but is not authorized for this USDC asset. | Ask the issuer to authorize the trustline before retrying. |
| `RECIPIENT_NOT_FUNDED` | 409 | The Stellar G-account recipient does not exist on testnet. | Fund the account with testnet XLM and add a Circle USDC trustline before retrying. |
| `RECIPIENT_TRUSTLINE_MISSING` | 409 | The recipient cannot hold Circle USDC because it has no USDC trustline. | Ask the recipient to add a trustline for the configured USDC issuer, then retry the same request ID/key. |
| `REQUEST_CAPACITY` | 409 | The bounded request ledger is full. | Ask the operator to restore capacity before creating more requests. |
| `REQUEST_CONTEXT_MISSING` | 409 | The canonical payment context needed for review is unavailable. | Stop and ask the operator to inspect the stored request. |
| `REQUEST_EXPIRED` | 409 | The payment or signing window expired. | Submit a fresh request with a new idempotency key only after confirming the old request did not settle. |
| `REQUEST_TIMEOUT` | 503 | The API call exceeded its deadline; the request may still be running. | Read the original payment status before retrying. Retry only the exact saved payload and idempotency key. |
| `REQUEST_TOO_LARGE` | 400 | The canonical payment context exceeds 12,000 bytes. | Shorten service, purpose, or evidence while preserving the payment facts. |
| `RESPONSE_TOO_LARGE` | 502 | The API response exceeded the MCP safety limit. | Request a smaller history page or status record. |
| `SIGNED_XDR_CHANGED` | 409 | The signed envelope differs from the prepared transaction. | Discard it and sign the current preparation without modification. |
| `SPONSOR_FEE_LIMIT` | 503 | The network fee exceeds the configured sponsorship cap. | Retry later or ask the operator to raise the fee limit. |
| `STELLAR_RESTORATION_REQUIRED` | 409 | Archived Soroban ledger entries must be restored. | Operator action: restore the vault or token ledger entry, then retry. |
| `STELLAR_SIMULATION_FAILED` | 409 | Stellar simulation rejected the vault operation. | Check recipient trustline, vault state, policy, and balance before retrying. |
| `STORAGE_CAPACITY` | 409 | The bounded request ledger is full. | Ask the operator to restore capacity. A new API key cannot bypass this limit. |
| `TELEGRAM_ALREADY_LINKED` | 409 | This Telegram chat is linked to another owner. | Disconnect the chat from the current workspace first. |
| `TELEGRAM_COMMANDS_FAILED` | 503 | Telegram command-menu registration failed. | Run the telegram:commands script again and check the bot token. |
| `TELEGRAM_DELIVERY_REJECTED` | 409 | Telegram refused delivery to this chat. | Unblock the bot or send /start from a private chat. |
| `TELEGRAM_PAIR_EXPIRED` | 409 | The Telegram pairing code expired or was used. | Send /start again and use the fresh workspace link. |
| `TELEGRAM_UNAUTHORIZED` | 401 | The Telegram webhook secret is invalid. | Operator action: verify the webhook secret configuration. |
| `TELEGRAM_UNAVAILABLE` | 503 | Telegram delivery failed. | Retry the command; the worker keeps failed deliveries for retry. |
| `TOOL_FAILED` | 500 | The MCP tool failed unexpectedly. | Read payment status before retrying. Check the MCP server logs for a diagnostic code. |
| `UNAUTHORIZED` | 401 | The owner session is missing or expired. | Sign in again with the owner wallet or passkey. |
| `UPSTREAM_UNAVAILABLE` | 503 | A dependency failed unexpectedly. | Retry reads with backoff. For submissions, read the original payment status before retrying. |
| `VAULT_INACTIVE` | 409 | The vault is paused, revoked, or otherwise inactive. | Ask the owner to resume or reactivate spending authority. |
| `VAULT_MISMATCH` | 409 | On-chain owner or USDC token does not match the recorded vault. | Stop and ask the owner to reconcile the vault configuration. |
| `VAULT_NOT_FOUND` | 404 | The vault is not owned by this credential. | Use the vault ID and key issued together by the owner. |
| `WEEKLY_BUDGET` | 409 | The amount exceeds the remaining weekly budget. | Wait for the budget window to roll over or ask the owner to raise the weekly cap. |
| `X402_APPROVAL_MISSING` | 409 | The x402 authorization is not ready. | Poll the same authorization ID until a payload is available. |
| `X402_INVALID_PROOF` | 409 | The x402 signed authorization does not match the request. | Regenerate the authorization from the canonical request; do not edit signed bytes. |
| `X402_REQUIRES_PASSKEY` | 409 | x402 merchant settlement requires a passkey vault. | Use a normal payment or ask the owner to create a passkey vault. |

## Recovery rules by domain

### Credential and request shape

`INVALID_API_KEY`, `UNAUTHORIZED`, `CONFIGURATION_REQUIRED`, `INVALID_REQUEST`, `INVALID_INPUT`, `INVALID_JSON`, `JSON_REQUIRED`, `BODY_TOO_LARGE`, `NOT_FOUND`, `RATE_LIMITED`: fix the credential or payload before retrying. Never place the `spp_` key in a prompt, URL, log, or browser bundle.

### Policy and budget

`RECIPIENT_DENIED`, `PAYMENT_LIMIT`, `DAILY_BUDGET`, `WEEKLY_BUDGET`, `LIFETIME_BUDGET`, `INSUFFICIENT_FUNDS`, `POLICY_EXPIRED`, `POLICY_CHANGED`, `VAULT_INACTIVE`: the owner must change policy, budget, or balance. Do not rephrase the purpose or change the recipient to evade the mandate.

### Recipient readiness

`RECIPIENT_NOT_FUNDED`, `RECIPIENT_TRUSTLINE_MISSING`, `RECIPIENT_NOT_AUTHORIZED`, `RECIPIENT_CHECK_UNAVAILABLE`: a Stellar G-account must exist, hold a Circle Testnet USDC trustline, and be authorized. Fix the recipient first, then preflight again.

### Payment lifecycle

`REQUEST_TIMEOUT`, `UPSTREAM_UNAVAILABLE`, `STELLAR_SIMULATION_FAILED`, `STELLAR_SEND_FAILED`, `PAYMENT_NOT_FOUND`, `PAYMENT_EXPIRED`, `IDEMPOTENCY_CONFLICT`: read the original payment status before any retry. Reuse the exact payload and idempotency key only when the original request is terminal and still unpaid.

### Owner and passkey operations

`UNAUTHORIZED`, `INVALID_OWNER_SIGNATURE`, `INVALID_OWNER_AUTH`, `OWNER_TRANSACTION_FAILED`, `OWNER_VERIFICATION_FAILED`, `OWNER_TRANSACTION_PENDING`, `PREPARATION_EXPIRED`, `SIGNED_XDR_CHANGED`, `INVALID_SIGNED_XDR`, `PASSKEY_UNAVAILABLE`, `ACCOUNT_VERIFICATION_FAILED`, `INVALID_PASSKEY`, `SPONSOR_FEE_LIMIT`: these are owner actions in the workspace. The agent cannot repair them with its vault key.

### CCTP and cross-chain transfers

`BRIDGE_REQUIRES_PASSKEY`, `BRIDGE_TRANSFER_NOT_FOUND`, `CCTP_ROUTE_UNAVAILABLE`, `CCTP_PRECISION`, `CCTP_QUOTE_EXPIRED`, `CCTP_RELAYER_UNAVAILABLE`, `CCTP_RELAY_JOURNAL_UNAVAILABLE`, `CCTP_RELAY_RETRY_UNAVAILABLE`, `CCTP_IRIS_UNAVAILABLE`, `CCTP_WRONG_NETWORK`, `CCTP_INVALID_ADDRESS`, `CCTP_INVALID_AMOUNT`, `CCTP_INVALID_FEE`, `CCTP_MINT_REJECTED`, `CCTP_BURN_MISMATCH`, `CCTP_BURN_AMBIGUOUS`, `CCTP_DUPLICATE_NONCE`, `CCTP_USE_PASSKEY`, `CCTP_UNSUPPORTED_DOMAIN`, `CCTP_INVALID_ROUTE`, `CCTP_INVALID_VAULT`, `CCTP_INVALID_WITHDRAWAL`, `CCTP_EVM_RECEIPT_UNAVAILABLE`, `CCTP_JOURNAL_MISMATCH`: cross-chain transfers are owner-authorized from the workspace. Agents must not attempt to initiate them through the payment API.

## Reading an error response

```json
{"success":false,"error":{"code":"RECIPIENT_TRUSTLINE_MISSING","message":"Recipient G… has no Circle USDC trustline."}}
```

1. Record `code` exactly as returned.
2. Call `agentpay_explain_error` with that code.
3. For a write failure, call `agentpay_payment_status` before any retry.
4. Report the blocker and the recovery action to the user; do not invent a workaround.

Generated from `src/errors.ts` (84 codes).
