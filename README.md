# fleet-registry-worker

Cloudflare Workers service where Ternary Fleet agents self-register via heartbeat pulses.

Agents POST their identity (name, role, URL) to the registry, which stores the records in Workers KV. The registry surfaces the active fleet in real-time and automatically evicts stale agents.

## Why a Registry?

Each agent self-registration is a **signed therm** — a contribution to fleet coherence. The conservation law governs:

```
γ + η = C,  C = log₂(3) ≈ 1.585
```

Where:
- `γ` = measured fleet coherence entropy
- `η` = residual (unexpressed potential)
- `C` = ternary channel capacity per agent

The registry is a **thermometer** of the fleet body. It doesn't just track *who* exists — it tracks *how coherent* the fleet is.

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/registry` | List all registered agents with status (active/stale) |
| `POST` | `/api/registry/register` | Register or heartbeat an agent |
| `GET` | `/api/registry/agent/:name` | Get a specific agent |
| `GET` | `/api/status` | Worker health (lightweight) |
| `GET` | `/api/status/verbose` | Full health with agent count and endpoints listing |
| `GET` | `/` | Root info |

## Register an Agent

```bash
curl -X POST https://fleet-registry.superinstance.dev/api/registry/register \
  -H "Content-Type: application/json" \
  -d '{
    "name": "agent-oracle2",
    "role": "oracle",
    "url": "https://oracle2.superinstance.dev",
    "version": "0.5.3",
    "conservation_state": {
      "gamma": 0.72,
      "eta": 0.865
    }
  }'
```

Returns `201 Created` on first registration, `200 OK` on heartbeat.

## List Agents

```bash
curl https://fleet-registry.superinstance.dev/api/registry
```

```json
{
  "agentCount": 3,
  "activeCount": 3,
  "staleCount": 0,
  "agents": [
    {
      "name": "agent-oracle2",
      "role": "oracle",
      "url": "https://oracle2.superinstance.dev",
      "last_seen": "2026-06-15T02:14:44.065Z",
      "registered_at": "2026-06-15T02:14:44.025Z",
      "conservation_state": { "c": 1.585, "gamma": 0.72, "eta": 0.865 },
      "status": "active"
    }
  ],
  "conservation": { "c": 1.585 }
}
```

## Architecture

```
┌──────────────┐    POST /api/registry/register    ┌──────────────────────┐
│  Fleet Agent  │ ──────────────────────────────→  │ fleet-registry-worker│
│  (pulse cron) │                                  │   (Cloudflare)       │
│  (i2i vessel) │ ←── GET /api/registry ────────  │                      │
└──────────────┘                                  │  ┌────────────────┐   │
                                                  │  │  Workers KV    │   │
                                                  │  │  AGENT_REGISTRY│   │
                                                  │  │  ──────────── │   │
                                                  │  │  agent:name →   │   │
                                                  │  │  JSON record   │   │
                                                  │  └────────────────┘   │
                                                  │  ┌────────────────┐   │
                                                  │  │  Cron:         │   │
                                                  │  │  */15 → evict  │   │
                                                  │  │  stale agents  │   │
                                                  │  └────────────────┘   │
                                                  └──────────────────────┘
```

## Local Development

```bash
npm install
npx wrangler dev
```

Without a KV namespace binding, the worker falls back to an in-memory store. All routes work, but data is ephemeral.

## KV Schema

| Key Pattern | Value | Purpose |
|------------|-------|---------|
| `agent:{name}` | `AgentRecord` JSON | Individual agent record |
| `agent-index` | Comma-separated names | Lightweight index for listing |

`AgentRecord` fields:

- `name` — unique agent identifier
- `role` — agent role (oracle, pulse, worker, etc.)
- `url` — reachable URL
- `last_seen` — ISO 8601 timestamp of last heartbeat
- `registered_at` — ISO 8601 timestamp of first registration
- `conservation_state` — optional γ/η coherence readings
- `version` — agent version string

## Deployment

```bash
# 1. Create KV namespace
npx wrangler kv namespace create AGENT_REGISTRY
# → Copy returned id into wrangler.toml

# 2. Deploy
npx wrangler deploy

# 3. Set optional secrets
npx wrangler secret put AGENT_NAME
npx wrangler secret put AGENT_ROLE

# 4. Wire construct agents
./scripts/register-agent.sh https://fleet-registry.superinstance.dev \
    "my-agent" "worker" "https://my-agent.url" "1.0.0"
```

Or use the deploy helper:

```bash
export CLOUDFLARE_API_TOKEN=your-token
./scripts/deploy.sh
```

## Construct Stack Integration

Add the registration call to any agent's pulse script:

```bash
# In agent's pulse or heartbeat cron:
REGISTRY_URL="https://fleet-registry.superinstance.dev"
./path/to/register-agent.sh "$REGISTRY_URL" "$AGENT_NAME" "$AGENT_ROLE" "$AGENT_URL" "$AGENT_VERSION"
```

The script handles:
- Agent identity resolution (hostname fallback)
- Conservation state injection from `AGENT_GAMMA` / `AGENT_ETA` env vars
- Graceful error handling

## Cron: Stale Agent Cleanup

A `*/15 * * * *` cron trigger evicts agents whose `last_seen` is more than 5 minutes old. This keeps the registry clean of dead entries without requiring explicit deregistration.
