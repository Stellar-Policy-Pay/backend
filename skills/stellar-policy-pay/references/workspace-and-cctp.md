# Owner workspace, Telegram, and CCTP

This file covers the surfaces an agent must **not** operate directly. Use it to explain owner-only actions, to route a user to the correct screen, and to avoid claiming that an unverified cross-chain route is live.

## Workspace sections

The signed-in vault workspace has four tabs. The selected vault is the one highlighted in the left-hand vault list.

| Tab | Purpose | Owner actions |
| --- | --- | --- |
| **Funding & access** | Vault balance, spend progress, Stellar transfers, CCTP panel, API keys, pause/revoke | Fund vault, Withdraw to the owner's Stellar account, Fund from another chain, Withdraw to another chain, Issue or rotate key, Pause, Revoke |
| **Policy** | Authoritative on-chain policy, mandate text, limits, expiry, allowlist | Edit policy, Resume with policy, Reactivate with policy |
| **Request history** | Agent payment requests, GenLayer verdicts, Stellar receipts | Review, open a receipt, diagnose a failed request |
| **Statistics** | Request counts, settled volume, success rate, 30-day volume, pending/failed counts, status breakdown, spend windows | Review agent health; no write action |

Funding and policy changes require an owner wallet signature or passkey confirmation. The vault API key cannot perform any of them.

The public `/scan` page (also linked from the landing page and workspace) is a read-only explorer for human users. It lists requests as cards and supports lookup by request ID or search text. Clicking a card shows verdict/denial state, paid status, route, bridge state, and source/destination transaction hashes and explorer links.

### Funding and withdrawal

- **Fund vault** moves USDC from the signed-in owner wallet or passkey smart account into the vault.
- **Withdraw** returns USDC to the owner's Stellar account. It is not a cross-chain transfer.
- **Fund from another chain** prepares a Circle CCTP deposit into the vault. EVM sources can be sent directly from a connected EVM wallet. Solana, Aptos, and Starknet use a prepared transaction handoff.
- **Withdraw to another chain** burns USDC from the vault and mints it to an external recipient through Circle CCTP. It requires a passkey vault and an enabled `27-<destination-domain>` route.

### API keys

**Issue or rotate key** returns one vault-scoped `spp_…` bearer key. Rotation immediately invalidates the previous key. The key can create and read payments for that vault only. It cannot fund, withdraw, bridge, change policy, pause, revoke, or issue another key.

### Policy editing

Policy edits are versioned on-chain. An open edit form is bound to the version it was opened from. If the version changes, the submit returns `POLICY_CHANGED`; cancel, refresh, and reopen the form. Stellar recipients must be `G…` or `C…` addresses. Under **Cross-chain destinations**, one bare EVM `0x…` address is expanded by the backend into every supported EVM CCTP route (including Arbitrum Sepolia); use `chain:address` only for a chain-specific route or a non-EVM chain such as `solana-devnet:…`. The backend and passkey authorization expand the same list before writing the V3 vault allowlist. The agent can then request USDC to any allowlisted chain/address through `destination_chain` — no owner withdrawal is required. V1/V2 vaults must be recreated as V3 to support cross-chain agent payouts.

## Telegram command center

The bot is `@stellarpolicypaybot`. Private-chat commands are registered with Telegram so they appear in the command menu before the user types `/`.

| Command | Result |
| --- | --- |
| `/start` | Link this private chat, or show the linked vault summary |
| `/vault` | Vault balances and status |
| `/policy` | Active spending policy summary |
| `/history` | Recent agent and bridge activity |
| `/stats` | Request and settlement statistics |
| `/activity` | Alias of `/history` |
| `/request` | Submit a governed spend request from this private chat |
| `/status` | Poll one request by ID |
| `/requests` | List recent agent requests |
| `/balance` | Spendable balance, weekly remaining, per-transaction cap, blockers |
| `/help` | Full command list |

Pairing flow:

1. Send `/start` to the bot in a private chat.
2. Open the returned workspace link and sign in as the vault owner.
3. Confirm **Link Telegram chat**. The server binds that private chat to the owner.
4. The bot sends a confirmation message immediately after linking.

If a chat is already linked, `/start` shows the current vault summary. To move the chat to another owner, disconnect it in the workspace first, then send `/start` again. Commands from groups, channels, or a different bot username are ignored. `/request` supports `service amount recipient [chain] [purpose]` or pipe-separated `service | amount | recipient | [chain] | [purpose]`; use `chain:address` or the chain argument for a cross-chain payout. The bot polls the request and sends status updates for pending work.

## CCTP model

Circle CCTP burns USDC on the source domain, waits for a Circle attestation, and mints the same amount on the destination domain. Stellar Testnet is Circle domain `27`; Base Sepolia is domain `6`.

Transfer states:

```text
awaiting_signature → awaiting_attestation → minting → complete
                                      ↘ failed
                                      ↘ verification_failed
```

- `awaiting_signature`: an owner passkey confirmation is still required. Withdrawal quotes expire; request a fresh quote instead of reusing an expired one.
- `awaiting_attestation`: the source burn succeeded and the backend is polling Circle Iris. Keep the transfer pending.
- `minting`: the destination relayer submitted the mint. Do not submit a second burn.
- `complete`: the destination receipt was verified. Report the source and destination hashes.
- `failed` / `verification_failed`: stop and inspect `error`, the source hash, and the destination receipt before retrying. A failed destination mint does not mean the source burn was reversed.

### Verified directions

The server exposes `GET /api/owner/bridge/routes` and public `GET /api/chains`. The chain registry lists every Circle CCTP Testnet chain supported by the protocol (EVM, Solana, Sui, Aptos, Starknet, Stellar). A direction is usable only when **both** the configuration pair is verified (`SPP_CCTP_VERIFIED_DIRECTIONS`) and a destination relayer is configured and funded. For agent cross-chain spend, `GET /api/chains` reports `spendEnabled` per chain; treat that live flag as authoritative rather than assuming any chain is funded.

The destination mint uses the configured relayer. EVM destinations support the 1Shot EIP-7710/EIP-7702 gasless flow when `SPP_CCTP_1SHOT_ENABLED=true`, the chain is in the 1Shot capability set, and the relayer wallet holds USDC on that chain to pay the 1Shot execution fee. The recipient never pays gas for a CCTP mint. If the 1Shot relayer is unavailable or unsupported for a chain, the backend falls back to the configured direct EVM relayer when one is available; that direct fallback requires native gas in the relayer account (`SPP_CCTP_EVM_RELAYER_KEY`). At the time of writing, 1Shot advertises Base Sepolia, Ethereum Sepolia, and Arc Testnet. Arbitrum Sepolia is supported through the direct EVM relayer and therefore needs Arbitrum Sepolia ETH in the relayer account.

Verified Stellar ↔ external history:

- `6-27` (Base Sepolia → Stellar Testnet): verified with a live 0.1 USDC deposit. Base burn `0x0ac068fb5e7273c7ba5fc13d35caf8f39597ac475feb00e4f83c6ad2c9344b82`; Stellar mint `ef6b6a246a64613b3dc6364a2e29b2e4667dfd11b33133e7ea4fa0465ffe4dfe`.
- `27-6` (Stellar Testnet → Base Sepolia): verified with a passkey-signed 0.1 USDC withdrawal. Stellar burn `e7cb8f512318b4cfe79397f9272bd3c1c1c712ebc85af21c93f2c4d2e7f82f66` (ledger 6274565) and Base Sepolia mint `0x727e8902cc46f9c2316a490d073ca4d30323381c512cc15eed99803399acd72e` (block 72373189).

Do not claim an unverified or unfunded chain is live. Circle Sandbox rejected the Stellar–Sui directions. The UI and `/api/chains` expose live availability; verify the specific chain before promising delivery.

### Entering an EVM recipient

1. Open **Funding & access**.
2. In **Cross-chain USDC**, select **Withdraw to another chain**.
3. Choose an enabled destination chain (for example **Base Sepolia**).
4. Paste a 20-byte EVM address such as `0x3610a353F24A5f6c48Ba8e2B86b594711f77726b` (or the correct address format for the chosen chain).
5. Enter a USDC amount with at most six decimal places, then **Review transfer**.
6. Review the quoted fee, net delivered amount, and destination. Sign with the owner passkey.
7. Keep the workspace open until the transfer reaches `complete`; then verify both explorer receipts.

The recipient must be an account address on the destination chain. Never paste a Stellar `G…` or `C…` address into the EVM recipient field. For agent payouts, add a bare `0x…` EVM address under **Policy → Cross-chain destinations** to allow it on every supported EVM CCTP chain, or add `chain:address` for a specific route, then pass the destination `chain` and `address` to the agent API. Never paste an EVM address into the Stellar **recipients** list.

## Agent boundaries and handoff wording

When a user asks to pay an EVM address from the agent, check `agentpay_get_chains` and `agentpay_get_policy`. If the exact destination is allowlisted and `spendEnabled` is true, run preflight and submit with `destination_chain`. If it is not allowlisted, say:

> That destination is not in this vault's allowlist (or the route is not currently enabled). The owner must add it under **Policy → Cross-chain destinations** on a V3 vault and ensure the chain reports `spendEnabled` before I can request the payment. I cannot change policy or sign owner-only actions.

When a route is disabled, say:

> That CCTP direction is not verified in this environment. I will not claim it is live. The owner can check the route state in the workspace before attempting the transfer.

Never:

- Ask for or accept an owner secret key, passkey private key, or session cookie.
- Create an owner withdrawal or policy change through a vault API key.
- Resubmit a cross-chain payment with a new burn because an attestation or relayer is slow.
- Claim a withdrawal is complete from a source burn hash alone.
- Retry a bridge burn because an attestation is slow.
