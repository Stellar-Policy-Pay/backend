# Stellar Policy Pay MCP server

The server exposes one vault per process. The API key is read from `AGENTPAY_API_KEY`; never put it in a prompt, URL, browser bundle, or committed file.

## Build and verify

```sh
cd backend
npm ci
npm run build
npm run mcp:verify
```

`npm run mcp:verify` starts an in-memory MCP session with a mocked AgentPay API, registers the full surface, and checks tool/resource/prompt schemas plus a sample error explanation.

## Register with Codex CLI

From the `backend` directory:

```sh
codex mcp add stellar-policy-pay \
  --env AGENTPAY_BASE_URL=https://stellar-policy-pay-api.vercel.app \
  --env AGENTPAY_API_KEY="$SPP_AGENT_API_KEY" \
  -- node "$PWD/dist/mcp/server.js"
```

Or copy `codex-config.toml` into `~/.codex/config.toml` and replace the placeholder path and key.

## Register with Claude Code

```sh
claude mcp add-json stellar-policy-pay '{
  "command": "node",
  "args": ["'$PWD'/dist/mcp/server.js"],
  "env": {
    "AGENTPAY_BASE_URL": "https://stellar-policy-pay-api.vercel.app",
    "AGENTPAY_API_KEY": "'$SPP_AGENT_API_KEY'"
  }
}'
```

## Claude Desktop, Cursor, and OpenClaw

Copy `mcp.json` (Cursor/OpenClaw) or `claude_desktop_config.json` (Claude Desktop) into the client's MCP configuration, then replace the absolute server path and key. OpenClaw accepts the same `mcpServers` JSON shape.

## Exposed surface

Tools: `agentpay_get_config`, `agentpay_get_vault`, `agentpay_get_policy`, `agentpay_list_recipients`, `agentpay_get_stats`, `agentpay_check_payment`, `agentpay_request_payment`, `agentpay_payment_status`, `agentpay_payment_history`, `agentpay_explain_error`, `agentpay_get_error_catalog`.

Resources: `agentpay://config`, `agentpay://vault/profile`, `agentpay://vault/policy`, `agentpay://vault/stats`, `agentpay://payments/{id}`, `agentpay://errors`, `agentpay://schema`.

Prompts: `pay_invoice`, `reconcile_payment`, `review_spending`, `explain_failure`.

Owner-only actions (policy edits, funding, withdrawals, key rotation, pause/revoke, passkey signing, and CCTP transfers) are intentionally not exposed. Use the workspace for those.
