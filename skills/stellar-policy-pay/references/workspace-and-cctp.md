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

### Funding and withdrawal

- **Fund vault** moves USDC from the signed-in owner wallet or passkey smart account into the vault.
- **Withdraw** returns USDC to the owner's Stellar account. It is not a cross-chain transfer.
- **Fund from another chain** prepares a Circle CCTP deposit into the vault. EVM sources can be sent directly from a connected EVM wallet. Solana, Aptos, and Starknet use a prepared transaction handoff.
- **Withdraw to another chain** burns USDC from the vault and mints it to an external recipient through Circle CCTP. It requires a passkey vault and an enabled `27-<destination-domain>` route.

### API keys

**Issue or rotate key** returns one vault-scoped `spp_…` bearer key. Rotation immediately invalidates the previous key. The key can create and read payments for that vault only. It cannot fund, withdraw, bridge, change policy, pause, revoke, or issue another key.

### Policy editing

Policy edits are versioned on-chain. An open edit form is bound to the version it was opened from. If the version changes, the submit returns `POLICY_CHANGED`; cancel, refresh, and reopen the form. Allowed recipients are Stellar `G…` or `C…` addresses. An EVM address is **not** a valid policy recipient for the agent payment path; use the CCTP withdrawal flow for an EVM destination.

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
| `/help` | Full command list |

Pairing flow:

1. Send `/start` to the bot in a private chat.
2. Open the returned workspace link and sign in as the vault owner.
3. Confirm **Link Telegram chat**. The server binds that private chat to the owner.
4. The bot sends a confirmation message immediately after linking.

If a chat is already linked, `/start` shows the current vault summary. To move the chat to another owner, disconnect it in the workspace first, then send `/start` again. Commands from groups, channels, or a different bot username are ignored.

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

The server exposes `GET /api/owner/bridge/routes`. A direction is usable only when **both** the configuration pair is verified (`SPP_CCTP_VERIFIED_DIRECTIONS`) and a destination relayer is configured.

Production history:

- `6-27` (Base Sepolia → Stellar Testnet): verified with a live 0.1 USDC deposit. Base burn `0x0ac068fb5e7273c7ba5fc13d35caf8f39597ac475feb00e4f83c6ad2c9344b82`; Stellar mint `ef6b6a246a64613b3dc6364a2e29b2e4667dfd11b33133e7ea4fa0465ffe4dfe`.
- `27-6` (Stellar Testnet → Base Sepolia): verified with a passkey-signed 0.1 USDC withdrawal. Stellar burn `e7cb8f512318b4cfe79397f9272bd3c1c1c712ebc85af21c93f2c4d2e7f82f66` (ledger 6274565) and Base Sepolia mint `0x727e8902cc46f9c2316a490d073ca4d30323381c512cc15eed99803399acd72e` (block 72373189).

Do not claim any other direction is live. Circle Sandbox rejected the Stellar–Sui directions. The UI hides or disables a direction when it is not verified.

### Entering an EVM recipient

1. Open **Funding & access**.
2. In **Cross-chain USDC**, select **Withdraw to another chain**.
3. Choose **Base Sepolia** as the destination chain.
4. Paste a 20-byte EVM address such as `0x3610a353F24A5f6c48Ba8e2B86b594711f77726b`.
5. Enter a USDC amount with at most six decimal places, then **Review transfer**.
6. Review the quoted fee, net delivered amount, and destination. Sign with the owner passkey.
7. Keep the workspace open until the transfer reaches `complete`; then verify both explorer receipts.

The recipient must be an account address on the destination chain. Never paste a Stellar `G…` or `C…` address into the EVM recipient field, and never paste an EVM address into the policy allowlist or the agent payment request.

## Agent boundaries and handoff wording

When a user asks to pay an EVM address, say:

> The agent payment API pays allowlisted Stellar recipients. To send vault USDC to an EVM address, the owner must use **Funding & access → Cross-chain USDC → Withdraw to another chain** after that CCTP direction is verified. I cannot sign that owner-only transfer.

When a route is disabled, say:

> That CCTP direction is not verified in this environment. I will not claim it is live. The owner can check the route state in the workspace before attempting the transfer.

Never:

- Ask for or accept an owner secret key, passkey private key, or session cookie.
- Create a bridge transfer through a vault API key.
- Claim a withdrawal is complete from a source burn hash alone.
- Retry a bridge burn because an attestation is slow.
