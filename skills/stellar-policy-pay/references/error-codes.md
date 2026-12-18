# Error catalog

Every documented API, MCP, Stellar, and CCTP error code. Codes are stable identifiers; messages may change. Always branch on `code`, never on the human-readable message.

Use `agentpay_explain_error` or `GET` responses to confirm the live status. The `HTTP` column is the expected status for the same failure returned by the REST API.

| Code | HTTP | Meaning | Recovery |
| --- | --- | --- | --- |
| `ACCOUNT_VERIFICATION_FAILED` | 409 | The passkey smart account could not be verified on-chain. | Retry sign-in after the deployment confirms; do not create a duplicate credential. |
| `ADDITIONAL_AUTH_REQUIRED` | 409 | The operation needs an owner authorization entry. | Use the owner/passkey signing flow; an executor key alone cannot authorize this action. |
| `API_KEY_BINDING_MISMATCH` | 401 | The signed API key is bound to another agent, treasury, settlement chain, or token. | Use the API key issued for this exact vault and network. Do not reuse keys across agents. |
| `API_KEY_EXPIRED` | 401 | The signed agent API key passed its 30-day expiry. | Ask the owner to issue a fresh API key from the workspace, then update the agent secret. |
| `API_KEY_POLICY_STALE` | 409 | The signed API key was issued for an older policy version. | Ask the owner to rotate the API key after the policy change, then retry the request. |
| `APPROVAL_MISSING` | 409 | Settlement needs a finalized approval that is not available yet. | Poll the same payment ID. Do not create a second payment. |
| `BODY_TOO_LARGE` | 413 | The request exceeds the 144 KB API limit. | Shorten evidence or split the request. Never truncate a payment amount or recipient. |
| `BRIDGE_REQUIRES_PASSKEY` | 409 | Cross-chain transfers require a passkey vault. | Use a passkey vault or ask the owner to create one. |
| `BRIDGE_TRANSFER_NOT_FOUND` | 404 | The bridge transfer does not belong to this vault. | List transfers for the vault and use a returned transfer ID. |
| `CCTP_1SHOT_CONFIG` | 503 | The 1Shot relayer URL is missing or is not a valid HTTPS endpoint. | Operator action: set SPP_CCTP_1SHOT_URL to the HTTPS 1Shot relayer endpoint. |
| `CCTP_1SHOT_DUPLICATE_TASK` | 409 | The 1Shot relayer already accepted this CCTP task. | Poll the existing 1Shot task instead of submitting a duplicate bundle. |
| `CCTP_1SHOT_ESTIMATE_FAILED` | 503 | The 1Shot relayer could not estimate the destination mint bundle. | Retry after a short backoff; verify the route is supported and the relayer is funded. |
| `CCTP_1SHOT_INSUFFICIENT_FEE` | 503 | The destination relayer account lacks USDC to pay the 1Shot execution fee. | Fund the EVM relayer wallet with USDC on the destination chain, then retry. |
| `CCTP_1SHOT_QUOTE_EXPIRED` | 409 | The 1Shot fee quote expired before submission. | Request a fresh quote and resubmit the idempotent bridge step. |
| `CCTP_1SHOT_RATE_LIMITED` | 429 | The 1Shot relayer rate limit was reached. | Wait for the relayer retry window, then retry without creating a new source burn. |
| `CCTP_1SHOT_RPC` | 503 | The 1Shot relayer rejected the request with an RPC error. | Inspect the relayer status and route, then retry with backoff; do not reburn. |
| `CCTP_1SHOT_TOKEN` | 503 | The 1Shot relayer does not accept USDC on the selected destination chain. | Choose another supported CCTP destination chain. |
| `CCTP_1SHOT_UNAVAILABLE` | 503 | The 1Shot relayer endpoint is unreachable. | Keep the transfer in bridging state and retry after a short backoff. |
| `CCTP_1SHOT_UNKNOWN_TASK` | 404 | The 1Shot task is not visible yet. | Poll the saved task ID after a delay; do not submit a duplicate task. |
| `CCTP_1SHOT_UNSUPPORTED` | 503 | The selected destination chain is unsupported by the 1Shot relayer or EIP-7702 flow. | Choose a supported destination route or use a chain with a configured relayer. |
| `CCTP_1SHOT_UPGRADE_REQUIRED` | 503 | The destination relayer account has incompatible code for EIP-7702 execution. | Operator action: reset or upgrade the destination relayer account configuration. |
| `CCTP_APTOS_MINT_SIMULATION` | 503 | Aptos could not simulate the CCTP mint transaction. | Retry after checking the Aptos relayer account and route configuration. |
| `CCTP_APTOS_NONCE_USED` | 503 | The Aptos CCTP nonce was already processed. | Verify the destination receipt and mark the transfer complete instead of resubmitting. |
| `CCTP_APTOS_RELAY_ACCOUNT` | 503 | The configured Aptos signer does not control the expected relay account. | Operator action: set the Aptos relayer key to the account that owns the relay. |
| `CCTP_APTOS_RPC_UNAVAILABLE` | 503 | The Aptos Testnet RPC was unavailable or rejected the request. | Retry the relay step with backoff; do not create a second burn. |
| `CCTP_APTOS_SDK_UNAVAILABLE` | 503 | The Aptos signing SDK is not installed in this deployment. | Operator action: install the Aptos SDK dependency and redeploy. |
| `CCTP_BURN_AMBIGUOUS` | 409 | Circle returned multiple possible CCTP burns for the same nonce. | Operator action: reconcile the source transaction and destination receipt before continuing. |
| `CCTP_BURN_MISMATCH` | 409 | The Circle burn or message does not match the approved transfer intent. | Stop. Inspect the source transaction and approved amount, recipient, and domain. |
| `CCTP_DUPLICATE_NONCE` | 409 | This Circle burn nonce is already tracked. | Use the existing transfer record; do not create a second record for the same burn. |
| `CCTP_EVM_RECEIPT_UNAVAILABLE` | 503 | The EVM RPC did not return complete CCTP mint receipt evidence. | Retry receipt verification before marking the transfer complete. |
| `CCTP_FEE_MISMATCH` | 409 | The executed CCTP fee exceeded the approved maximum fee. | Stop the transfer and request a fresh quote if a new transfer is intended. |
| `CCTP_INVALID_ADDRESS` | 400 | The address is invalid for the selected chain family. | Use the exact address format for the destination chain. |
| `CCTP_INVALID_AMOUNT` | 400 | The CCTP amount is zero or outside the supported range. | Use a positive amount within the route limits. |
| `CCTP_INVALID_ATTESTATION` | 409 | Circle returned a malformed or incomplete CCTP attestation. | Keep the transfer pending and wait for a valid Circle attestation; do not reburn. |
| `CCTP_INVALID_FEE` | 400 | The CCTP fee is invalid or exceeds the transfer amount. | Request a fresh quote from the API. |
| `CCTP_INVALID_RELAYER` | 400 | The configured CCTP relayer is malformed, duplicated by domain, or has an invalid key. | Operator action: correct the relayer key/configuration and redeploy. |
| `CCTP_INVALID_ROUTE` | 409 | The selected route is incomplete, unsupported, or does not originate or terminate on Stellar Testnet. | Choose a supported CCTP Testnet direction and include the full source/destination details. |
| `CCTP_INVALID_SOLANA_TOKEN_ACCOUNT` | 409 | The Solana recipient does not hold an initialized, unfrozen official Devnet USDC token account. | Create or verify the recipient token account for the official Devnet USDC mint, then retry. |
| `CCTP_INVALID_TRANSACTION_HASH` | 409 | The CCTP transaction hash is missing or invalid for the selected chain. | Submit the exact source transaction hash returned by the chain or relayer. |
| `CCTP_INVALID_TRANSFER_ID` | 400 | The CCTP transfer identifier is not a 32-byte hex value. | Generate and supply a unique 0x-prefixed 32-byte transfer identifier. |
| `CCTP_INVALID_VAULT` | 400 | The Stellar vault address is invalid or is not an allowed deposit recipient. | Use the owner’s deployed Stellar C-address vault. |
| `CCTP_INVALID_WITHDRAWAL` | 400 | The withdrawal transfer identifier or signing expiry is invalid. | Request a fresh withdrawal quote and sign before its expiry. |
| `CCTP_IRIS_UNAVAILABLE` | 503 | Circle attestation service is unavailable. | Keep the transfer pending and retry polling; do not burn a second transfer. |
| `CCTP_JOURNAL_MISMATCH` | 409 | A saved relayer transaction journal does not match the prepared CCTP mint. | Operator action: reconcile the persisted journal and destination transaction before retrying. |
| `CCTP_MINT_JOURNAL_INVALID` | 409 | The persisted Aptos or relayer mint journal is malformed or inconsistent. | Stop automatic retries and reconcile the destination transaction manually. |
| `CCTP_MINT_REJECTED` | 409 | The destination mint reverted. | Reconcile the destination transaction and destination recipient before retrying. |
| `CCTP_MINT_UNEXPECTED_AUTH` | 409 | Stellar returned unexpected authorization entries for the CCTP mint. | Operator action: inspect the relay simulation and fee-sponsor configuration. |
| `CCTP_PRECISION` | 400 | CCTP amounts allow at most six decimal places. | Round the amount to six decimals and request a fresh quote. |
| `CCTP_QUOTE_EXPIRED` | 409 | The bridge quote or signing window expired. | Request a fresh transfer quote and sign it before the deadline. |
| `CCTP_QUOTE_UNAVAILABLE` | 503 | Circle could not quote this CCTP route right now. | Retry after a short backoff or choose another supported destination chain. |
| `CCTP_RELAY_JOURNAL_UNAVAILABLE` | 503 | The destination mint journal could not be persisted. | Retry after a short backoff. The source burn remains tracked. |
| `CCTP_RELAY_RETRY_UNAVAILABLE` | 503 | The relayer cannot rebroadcast the saved mint. | Operator action: reconcile the destination transaction before retrying. |
| `CCTP_RELAYER_UNAVAILABLE` | 503 | No destination relayer is configured for this route. | Choose a supported destination or wait for operator configuration. |
| `CCTP_RETRY` | 503 | The cross-chain relay step failed and remains retryable. | Read the bridge transfer status and retry the worker; do not burn a second transfer. |
| `CCTP_ROUTE_UNAVAILABLE` | 409 | The requested CCTP direction is disabled or unverified. | Use a verified direction. Do not assume every registry route is enabled. |
| `CCTP_SOLANA_AUTH` | 400 | The Solana mint transaction must be signed only by the configured fee payer. | Operator action: correct the Solana relayer signing path. |
| `CCTP_SOLANA_RPC` | 503 | The Solana Devnet relayer returned an unusable RPC response. | Retry after a short backoff; keep the source burn tracked. |
| `CCTP_SOLANA_SIZE` | 409 | The Solana CCTP mint exceeds the transaction packet size limit. | Operator action: inspect the Solana message/account layout; do not retry blindly. |
| `CCTP_SOURCE_ALREADY_SAVED` | 409 | This bridge transfer already tracks a source transaction. | Continue polling the existing transfer instead of submitting a second source transaction. |
| `CCTP_SPONSOR_FEE_LIMIT` | 503 | The CCTP destination mint fee exceeds the configured sponsor limit. | Wait for lower fees or operator action to raise the configured fee limit. |
| `CCTP_STARKNET_NONCE_USED` | 503 | The Starknet CCTP nonce was already processed and needs receipt verification. | Reconcile the destination receipt before attempting another mint. |
| `CCTP_STARKNET_RPC_UNAVAILABLE` | 503 | The Starknet Sepolia RPC was unavailable or returned invalid data. | Retry after a short backoff and confirm the Starknet RPC configuration. |
| `CCTP_STARKNET_SDK_UNAVAILABLE` | 503 | The Starknet SDK is not installed in this deployment. | Operator action: install the Starknet SDK dependency and redeploy. |
| `CCTP_UNSUPPORTED_DOMAIN` | 400 | The requested chain is not in the Circle CCTP Testnet registry. | Call GET /api/v1/chains and choose a listed chain slug or CCTP domain. |
| `CCTP_USE_PASSKEY` | 409 | Withdrawals must be approved with the passkey flow. | Sign the prepared withdrawal in the workspace; do not use the deposit tracking endpoint. |
| `CCTP_VAULT_UPGRADE_REQUIRED` | 409 | This vault was created before cross-chain destinations were supported. | Ask the owner to create a new vault on the current contract version. |
| `CCTP_WRONG_NETWORK` | 409 | A relayer is pointed at the wrong chain or network. | Operator action: correct the relayer RPC/network configuration. |
| `CHALLENGE_EXPIRED` | 401 | The sign-in or passkey challenge expired or was already used. | Request a fresh sign-in or passkey challenge and complete it promptly. |
| `CHALLENGE_LIMIT` | 429 | Too many active sign-in challenges were requested. | Wait five minutes or reuse the existing challenge. |
| `CONFIGURATION_REQUIRED` | 500 | The MCP client is missing a valid base URL or vault key. | Set AGENTPAY_BASE_URL to the HTTPS app origin and AGENTPAY_API_KEY to a vault key. |
| `DAILY_BUDGET` | 409 | The amount exceeds the remaining daily budget. | Wait for the next UTC day or ask the owner to raise the daily cap. |
| `DESTINATION_DENIED` | 409 | The cross-chain destination is not in the vault bridge allowlist. | Ask the owner to add a bare `0x…` EVM address (which covers all supported EVM CCTP chains) or the exact `chain:address` destination and publish a new policy version. |
| `EXECUTOR_CHANGED` | 409 | The vault executor no longer matches the settlement signer. | Stop. The operator must rotate or reconcile the executor before payments can settle. |
| `EXECUTOR_IS_OWNER` | 400 | The vault owner wallet is the same as the service executor wallet. | Use a distinct owner wallet; the executor must remain a separate service key. |
| `GOVERNANCE_POLICY_MISMATCH` | 409 | The GenLayer decision references a different policy or request. | Stop. The operator must reconcile the governance record. |
| `IDEMPOTENCY_CONFLICT` | 409 | The idempotency key was already used with a different payload. | Retrieve the original payment. Reuse its exact payload and key; never mint a new key to guess. |
| `INSUFFICIENT_FUNDS` | 409 | The vault does not have enough available USDC after reservations. | Ask the owner to fund the vault or wait for pending payments to resolve. |
| `INVALID_AMOUNT` | 400 | The USDC amount is zero, negative, malformed, or outside Stellar limits. | Enter a positive decimal USDC amount with at most seven fractional digits. |
| `INVALID_API_KEY` | 401 | The vault API key is missing, malformed, rotated, or revoked. | Ask the owner to issue or rotate the vault key, then update the agent secret. |
| `INVALID_BUDGET` | 400 | The policy budget limits are inconsistent or do not match the vault version. | Order limits per-payment ≤ daily ≤ weekly ≤ lifetime and set daily budgets only for V3/passkey vaults. |
| `INVALID_DESTINATION` | 400 | The destination chain or address is invalid for the selected chain family. | Use a supported CCTP chain slug (for example base-sepolia) and an address for that chain. |
| `INVALID_EXPIRY` | 400 | The policy expiry is not in the future. | Choose a future mandate expiry date and time. |
| `INVALID_GOVERNANCE_RECORD` | 503 | GenLayer returned malformed decision data. | Retry the same payment; the worker will re-read the governance record. |
| `INVALID_INPUT` | 400 | A field is missing or malformed. | Correct the named field and resubmit. Do not guess units or address formats. |
| `INVALID_JSON` | 400 | The request body is not valid UTF-8 JSON. | Send an application/json body produced by a JSON serializer. |
| `INVALID_ORIGIN` | 403 | The browser request did not come from the configured application origin. | Use the deployed workspace origin configured in SPP_APP_ORIGIN. |
| `INVALID_OWNER_AUTH` | 400 | The passkey authorization entry is malformed or out of scope. | Re-run the workspace signing flow and submit the returned auth entry unchanged. |
| `INVALID_OWNER_SIGNATURE` | 400 | The owner signature does not match the prepared transaction. | Sign with the owner wallet or passkey that controls the vault. |
| `INVALID_PASSKEY` | 400 | The passkey assertion did not validate. | Use the passkey registered for this origin and sign the server challenge unchanged. |
| `INVALID_REQUEST` | 400 | The local MCP tool input is malformed. | Correct the parameter types and retry the same tool call. |
| `INVALID_RESPONSE` | 502 | The API returned a payload that did not match the expected schema. | Do not act on the response. Retry the read; if it persists, contact the operator. |
| `INVALID_SIGNATURE` | 401 | The wallet signature does not match the sign-in challenge. | Sign the exact challenge with the wallet that requested it. |
| `INVALID_SIGNED_XDR` | 400 | The submitted signed transaction is invalid. | Re-sign the exact prepared transaction envelope. |
| `INVALID_VAULT_SNAPSHOT` | 503 | The vault did not report its expected daily spending state. | Retry after the chain state is consistent; check that the vault is V3. |
| `JSON_REQUIRED` | 415 | The request did not declare an application/json body. | Set Content-Type: application/json and include a body. |
| `LEASE_LOST` | 409 | Another worker took over this payment or the worker lease expired. | Stop processing and re-read the payment before taking any further action. |
| `LIFETIME_BUDGET` | 409 | The amount exceeds the remaining lifetime authority. | Ask the owner to publish a new mandate with a larger lifetime cap. |
| `NETWORK_UNAVAILABLE` | 503 | The MCP server could not reach Stellar Policy Pay. | Check connectivity, then retrieve status before retrying a write. |
| `NOT_FOUND` | 404 | The API route does not exist. | Check the route against the API reference. Do not invent endpoints. |
| `OPERATION_NOT_FOUND` | 404 | The prepared owner transaction was not found or already expired. | Reopen the action, prepare a fresh transaction, and sign it promptly. |
| `OWNER_SESSION_CHANGED` | 401 | This tab is signed in as a different owner. | Sign in again with the current owner wallet or passkey before retrying. |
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
| `SPONSOR_BUSY` | 503 | The Stellar fee sponsor is handling another action. | Retry the owner authorization after a short delay. |
| `SPONSOR_FEE_LIMIT` | 503 | The network fee exceeds the configured sponsorship cap. | Retry later or ask the operator to raise the fee limit. |
| `STELLAR_HISTORY_UNAVAILABLE` | 503 | Stellar did not return the ledger history needed to reconcile a transaction. | Retry reconciliation later; do not submit a duplicate transaction. |
| `STELLAR_READ_UNAVAILABLE` | 503 | Stellar did not return the requested vault data. | Retry the read after a short backoff. |
| `STELLAR_RESTORATION_REQUIRED` | 409 | Archived Soroban ledger entries must be restored. | Operator action: restore the vault or token ledger entry, then retry. |
| `STELLAR_SIMULATION_FAILED` | 409 | Stellar simulation rejected the vault operation. | Check recipient trustline, vault state, policy, and balance before retrying. |
| `STELLAR_SNAPSHOT_PENDING` | 503 | Stellar has not returned the post-transaction vault state yet. | Wait a few seconds and poll the operation again. |
| `STORAGE_CAPACITY` | 409 | The bounded request ledger is full. | Ask the operator to restore capacity. A new API key cannot bypass this limit. |
| `STORE_CONTENTION` | 503 | The datastore was busy while updating state. | Retry the request after a short backoff. |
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
| `X402_UNAVAILABLE` | 503 | Merchant x402 authorization is not enabled on this deployment. | Use a standard payout or ask the operator to enable x402 support. |

## Recovery rules by domain

### Credential, origin, and request shape

`INVALID_API_KEY`, `API_KEY_EXPIRED`, `API_KEY_BINDING_MISMATCH`, `API_KEY_POLICY_STALE`, `UNAUTHORIZED`, `OWNER_SESSION_CHANGED`, `CONFIGURATION_REQUIRED`, `INVALID_REQUEST`, `INVALID_INPUT`, `INVALID_JSON`, `JSON_REQUIRED`, `BODY_TOO_LARGE`, `NOT_FOUND`, `RATE_LIMITED`, `INVALID_ORIGIN`, `CHALLENGE_EXPIRED`, `CHALLENGE_LIMIT`, `INVALID_SIGNATURE`: fix the credential, origin, or payload before retrying. Never place the `spp_` key in a prompt, URL, log, or browser bundle. Re-read live binding/expiry before concluding a key is invalid.

### Policy, budgets, and destination allowlists

`RECIPIENT_DENIED`, `DESTINATION_DENIED`, `PAYMENT_LIMIT`, `DAILY_BUDGET`, `WEEKLY_BUDGET`, `LIFETIME_BUDGET`, `INSUFFICIENT_FUNDS`, `POLICY_EXPIRED`, `POLICY_CHANGED`, `VAULT_INACTIVE`, `INVALID_AMOUNT`, `INVALID_BUDGET`, `INVALID_EXPIRY`, `EXECUTOR_IS_OWNER`, `CCTP_VAULT_UPGRADE_REQUIRED`: the owner must change policy, allowlist, budget, or balance. For cross-chain spend the V3 policy must contain the exact chain/domain and 32-byte recipient; do not rephrase purpose or swap recipients to evade the mandate. V1/V2 vaults cannot be upgraded in place for destinations.

### Recipient readiness

`RECIPIENT_NOT_FUNDED`, `RECIPIENT_TRUSTLINE_MISSING`, `RECIPIENT_NOT_AUTHORIZED`, `RECIPIENT_CHECK_UNAVAILABLE`: a Stellar G-account must exist, hold a Circle Testnet USDC trustline, and be authorized. Fix the recipient first, then preflight again.

### Payment lifecycle and idempotency

`REQUEST_TIMEOUT`, `UPSTREAM_UNAVAILABLE`, `STELLAR_SIMULATION_FAILED`, `STELLAR_SEND_FAILED`, `STELLAR_READ_UNAVAILABLE`, `STELLAR_HISTORY_UNAVAILABLE`, `STELLAR_SNAPSHOT_PENDING`, `PAYMENT_NOT_FOUND`, `PAYMENT_EXPIRED`, `PAYMENT_CHALLENGE_REQUIRED`, `IDEMPOTENCY_CONFLICT`, `INVALID_VAULT_SNAPSHOT`, `LEASE_LOST`, `STORE_CONTENTION`: read the original payment status or recover by idempotency key before any retry. Repeating the exact payload/key replays the existing record; changed details under the same key return `IDEMPOTENCY_CONFLICT`. Never mint a new key to guess whether a prior payment happened. A transaction hash alone does not prove settlement.

### Owner, passkey, and governance operations

`UNAUTHORIZED`, `INVALID_OWNER_SIGNATURE`, `INVALID_OWNER_AUTH`, `OWNER_TRANSACTION_FAILED`, `OWNER_VERIFICATION_FAILED`, `OWNER_TRANSACTION_PENDING`, `OPERATION_NOT_FOUND`, `PREPARATION_EXPIRED`, `SIGNED_XDR_CHANGED`, `INVALID_SIGNED_XDR`, `PASSKEY_UNAVAILABLE`, `ACCOUNT_VERIFICATION_FAILED`, `INVALID_PASSKEY`, `SPONSOR_BUSY`, `SPONSOR_FEE_LIMIT`, `GOVERNANCE_POLICY_MISMATCH`, `INVALID_GOVERNANCE_RECORD`, `REQUEST_CONTEXT_MISSING`, `APPROVAL_MISSING`, `POLICY_REJECTED`: these are owner/operator actions in the workspace. The agent cannot repair them with its vault key.

### CCTP and cross-chain transfers

`BRIDGE_REQUIRES_PASSKEY`, `BRIDGE_TRANSFER_NOT_FOUND`, `CCTP_ROUTE_UNAVAILABLE`, `CCTP_PRECISION`, `CCTP_QUOTE_EXPIRED`, `CCTP_RELAYER_UNAVAILABLE`, `CCTP_RELAY_JOURNAL_UNAVAILABLE`, `CCTP_RELAY_RETRY_UNAVAILABLE`, `CCTP_IRIS_UNAVAILABLE`, `CCTP_WRONG_NETWORK`, `CCTP_INVALID_ADDRESS`, `CCTP_INVALID_AMOUNT`, `CCTP_INVALID_FEE`, `CCTP_MINT_REJECTED`, `CCTP_MINT_JOURNAL_INVALID`, `CCTP_MINT_UNEXPECTED_AUTH`, `CCTP_BURN_MISMATCH`, `CCTP_BURN_AMBIGUOUS`, `CCTP_DUPLICATE_NONCE`, `CCTP_INVALID_ATTESTATION`, `CCTP_FEE_MISMATCH`, `CCTP_EVM_RECEIPT_UNAVAILABLE`, `CCTP_INVALID_ROUTE`, `CCTP_INVALID_VAULT`, `CCTP_INVALID_WITHDRAWAL`, `CCTP_INVALID_TRANSFER_ID`, `CCTP_INVALID_TRANSACTION_HASH`, `CCTP_INVALID_RELAYER`, `CCTP_JOURNAL_MISMATCH`, `CCTP_SOURCE_ALREADY_SAVED`, `CCTP_SPONSOR_FEE_LIMIT`, `CCTP_RETRY`, `CCTP_UNSUPPORTED_DOMAIN`, `CCTP_USE_PASSKEY`, `CCTP_SOLANA_AUTH`, `CCTP_SOLANA_RPC`, `CCTP_SOLANA_SIZE`, `CCTP_INVALID_SOLANA_TOKEN_ACCOUNT`, `CCTP_APTOS_MINT_SIMULATION`, `CCTP_APTOS_NONCE_USED`, `CCTP_APTOS_RELAY_ACCOUNT`, `CCTP_APTOS_RPC_UNAVAILABLE`, `CCTP_APTOS_SDK_UNAVAILABLE`, `CCTP_STARKNET_NONCE_USED`, `CCTP_STARKNET_RPC_UNAVAILABLE`, `CCTP_STARKNET_SDK_UNAVAILABLE`, `CCTP_1SHOT_CONFIG`, `CCTP_1SHOT_DUPLICATE_TASK`, `CCTP_1SHOT_ESTIMATE_FAILED`, `CCTP_1SHOT_INSUFFICIENT_FEE`, `CCTP_1SHOT_QUOTE_EXPIRED`, `CCTP_1SHOT_RATE_LIMITED`, `CCTP_1SHOT_RPC`, `CCTP_1SHOT_TOKEN`, `CCTP_1SHOT_UNAVAILABLE`, `CCTP_1SHOT_UNKNOWN_TASK`, `CCTP_1SHOT_UNSUPPORTED`, `CCTP_1SHOT_UPGRADE_REQUIRED`: agents can initiate allowlisted cross-chain payments on V3 vaults, but must never create a second burn because attestation or relaying is slow. Read `bridge.status`, both transaction hashes, and the public explorer record. Destination funding/relayer configuration is operator action.

### Telegram

`TELEGRAM_PAIR_EXPIRED`, `TELEGRAM_ALREADY_LINKED`, `TELEGRAM_UNAUTHORIZED`, `TELEGRAM_UNAVAILABLE`, `TELEGRAM_DELIVERY_REJECTED`, `TELEGRAM_COMMANDS_FAILED`: these are bot/linking issues. Send `/start` again for a fresh pairing link; operators should verify the webhook secret, bot token, and command-menu registration.

## Reading an error response

```json
{"success":false,"error":{"code":"RECIPIENT_TRUSTLINE_MISSING","message":"Recipient G… has no Circle USDC trustline.","requestId":"…"}}
```

1. Record `code` exactly as returned.
2. Call `agentpay_explain_error` with that code.
3. For a write failure, call `agentpay_payment_status` or `agentpay_recover_payment` before any retry.
4. Report the blocker and the recovery action to the user; do not invent a workaround.

Generated from `src/errors.ts` (151 codes).
