# MCP setup

This repo includes a minimal Node-based MCP server (examples/mcp-server) exposing two actions:
- createGithubIssue
- triggerN8nWebhook

It communicates over HTTP for demo simplicity. In your org, host it behind TLS as well. You can extend this server to wrap internal systems with strict input validation and audit logs.

Access controls built into the server:
- Every `/action/*` call needs the shared secret from `MCP_API_KEY`, sent as `Authorization: Bearer <key>` (or `X-API-Key`). Without `MCP_API_KEY` the actions are disabled.
- `createGithubIssue` only writes to `TARGET_REPO` and any repos listed in `ALLOWED_REPOS`.
- `triggerN8nWebhook` only posts to URLs under an `ALLOWED_WEBHOOK_PREFIXES` entry (for example `http://n8n:5678/webhook/`), does not follow redirects, and times out after 10 seconds. This stops it from being used to reach other internal services.

Setup:
1. Configure env in `.env` for GitHub tokens.
2. Start via docker compose (see examples/docker-compose.yml).
3. Test health: `curl http://localhost:8090/health`
4. Run the unit tests: `cd examples/mcp-server && npm ci && npm test`

Extending:
- Add new actions in `index.js` with clear schemas.
- Keep side effects idempotent; return correlation IDs.