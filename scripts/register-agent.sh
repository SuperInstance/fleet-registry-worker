#!/bin/bash
# ──────────────────────────────────────────────────────────────
# register-agent.sh — Register this agent with the fleet registry
#
# Called from construct stack (pulse agents, hourly cron, etc.)
# POSTs agent identity to the fleet registry Worker.
#
# Usage:
#   ./register-agent.sh <registry-url> [name] [role] [url] [version]
#
# Environments:
#   REGISTRY_URL   — fallback base URL for the registry worker
#   AGENT_NAME     — agent name (defaults to hostname)
#   AGENT_ROLE     — agent role (defaults to "pulse-agent")
#   AGENT_URL      — agent's own reachable URL
#   AGENT_VERSION  — agent version string
#
# Example:
#   ./register-agent.sh https://fleet-registry.superinstance.dev \
#       "pulse-agent-01" "pulse" "https://pulse.superinstance.dev" "1.2.0"
#
# Conservation context:
#   Each registration is a signed therm in the ternary conservation:
#     γ + η = C, C = log₂(3) ≈ 1.585
#   Agents may optionally include γ/η to track fleet coherence.
# ──────────────────────────────────────────────────────────────

set -euo pipefail

# ── Configuration ──────────────────────────────────────────

REGISTRY_URL="${1:-${REGISTRY_URL:-}}"
AGENT_NAME="${2:-${AGENT_NAME:-$(hostname)}}"
AGENT_ROLE="${3:-${AGENT_ROLE:-pulse-agent}}"
AGENT_URL="${4:-${AGENT_URL:-}}"
AGENT_VERSION="${5:-${AGENT_VERSION:-1.0.0}}"

# ── Validation ─────────────────────────────────────────────

if [ -z "$REGISTRY_URL" ]; then
  echo "[register-agent] ERROR: No registry URL provided."
  echo "Usage: $0 <registry-url> [name] [role] [url] [version]"
  echo "   or: export REGISTRY_URL=https://fleet-registry.superinstance.dev"
  exit 1
fi

# Derive URL from hostname if not set
if [ -z "$AGENT_URL" ]; then
  AGENT_URL="http://${AGENT_NAME}.ternary.local"
fi

REGISTER_ENDPOINT="${REGISTRY_URL}/api/registry/register"

# ── Build payload ──────────────────────────────────────────

# Optional conservation state from environment (agents may export)
CONSERVATION_PAYLOAD=""
if [ -n "${AGENT_GAMMA:-}" ] || [ -n "${AGENT_ETA:-}" ]; then
  CONSERVATION_PAYLOAD=", \"conservation_state\": {"
  CONSERVATION_PAYLOAD+="\"c\": $(echo "l(3)/l(2)" | bc -l 2>/dev/null || echo 1.585)"
  [ -n "${AGENT_GAMMA:-}" ] && CONSERVATION_PAYLOAD+=", \"gamma\": ${AGENT_GAMMA}"
  [ -n "${AGENT_ETA:-}" ] && CONSERVATION_PAYLOAD+=", \"eta\": ${AGENT_ETA}"
  CONSERVATION_PAYLOAD+=" }"
fi

PAYLOAD=$(cat <<EOF
{
  "name": "${AGENT_NAME}",
  "role": "${AGENT_ROLE}",
  "url": "${AGENT_URL}",
  "version": "${AGENT_VERSION}"
  ${CONSERVATION_PAYLOAD}
}
EOF
)

# ── Request ────────────────────────────────────────────────

echo "[register-agent] Registering ${AGENT_NAME} (${AGENT_ROLE}) → ${REGISTER_ENDPOINT}"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "${REGISTER_ENDPOINT}" \
  -H "Content-Type: application/json" \
  -d "${PAYLOAD}" 2>&1)

HTTP_CODE=$(echo "${RESPONSE}" | tail -1)
BODY=$(echo "${RESPONSE}" | head -n -1)

if [ "${HTTP_CODE}" -ge 200 ] && [ "${HTTP_CODE}" -lt 300 ]; then
  ACTION=$(echo "${BODY}" | python3 -c "import sys,json; print(json.load(sys.stdin).get('action','unknown'))" 2>/dev/null || echo "unknown")
  echo "[register-agent] ✓ ${ACTION} successful (HTTP ${HTTP_CODE})"
else
  echo "[register-agent] ✗ Registration failed (HTTP ${HTTP_CODE})"
  echo "${BODY}"
  exit 1
fi
