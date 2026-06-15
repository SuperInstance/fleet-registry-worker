#!/bin/bash
# ──────────────────────────────────────────────────────────────
# deploy.sh — Deploy fleet-registry-worker to Cloudflare
#
# Prerequisites:
#   1. CLOUDFLARE_API_TOKEN set in environment
#   2. KV namespace already created:
#      npx wrangler kv namespace create AGENT_REGISTRY
#      # → copy the returned id into wrangler.toml
#   3. (Optional) Set secrets:
#      npx wrangler secret put AGENT_NAME
#      npx wrangler secret put AGENT_ROLE
# ──────────────────────────────────────────────────────────────

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "${SCRIPT_DIR}/.."

echo "═══ Deploying fleet-registry-worker ═══"

# 1. Type-check
echo "→ Type-checking..."
npx tsc --noEmit

# 2. Deploy
echo "→ Deploying to Cloudflare Workers..."
npx wrangler deploy

echo "═══ Deploy complete ═══"
echo ""
echo "Next steps:"
echo "  1. Set secrets: npx wrangler secret put AGENT_NAME"
echo "  2. Test: curl https://fleet-registry-worker.<your-subdomain>.workers.dev/api/status"
echo "  3. Wire agents: ./scripts/register-agent.sh https://fleet-registry-worker.<your-subdomain>.workers.dev"
