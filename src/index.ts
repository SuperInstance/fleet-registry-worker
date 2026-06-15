/**
 * fleet-registry-worker — Agent Self-Registration Registry
 *
 * Cloudflare Workers service where fleet agents self-register
 * via heartbeat pulses.  Persistence via Workers KV (with
 * in-memory fallback for local dev).
 *
 * Endpoints:
 *   GET  /api/registry              — list all registered agents with status
 *   POST /api/registry/register     — register or heartbeat an agent
 *   GET  /api/registry/agent/:name  — get specific agent
 *   GET  /api/status                — worker health
 *
 * Cron:
 *   every 15 min  — stale agent cleanup (evict agents >5 min stale)
 *
 * Conservation law: γ + η = C,  C = log₂(3) ≈ 1.585
 * Each self-registration is a signed therm — preserving fleet coherence.
 */

// ============================================================
// Types
// ============================================================

interface Env {
  AGENT_REGISTRY?: KVNamespace;

  // Optional identity overrides
  AGENT_NAME?: string;
  AGENT_ROLE?: string;
  REGISTRY_URL?: string;
}

interface AgentRecord {
  name: string;
  role: string;
  url: string;
  last_seen: string;       // ISO 8601
  registered_at: string;   // ISO 8601
  conservation_state?: {
    gamma?: number;
    eta?: number;
    c: number;
  };
  version?: string;
}

interface RegisterRequest {
  name: string;
  role: string;
  url: string;
  version?: string;
  conservation_state?: {
    gamma?: number;
    eta?: number;
  };
}



// ============================================================
// Constants
// ============================================================

const VERSION = '1.0.0';
const STALE_AFTER_SECONDS = 300; // 5 minutes
const C = Math.log2(3); // ≈ 1.585 bits — ternary channel capacity per agent

// ============================================================
// Module-level state (per-isolate)
// ============================================================

const state = {
  startTime: Date.now(),
  lastGc: null as string | null,
  kvReads: 0,
  kvWrites: 0,
};

// ============================================================
// In-memory fallback store (used when KV is not bound)
// ============================================================

class MemoryStore {
  private store = new Map<string, string>();
  private index = new Set<string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async getIndex(): Promise<string[]> {
    return [...this.index];
  }

  async addToIndex(name: string): Promise<void> {
    this.index.add(name);
  }

  async removeFromIndex(name: string): Promise<void> {
    this.index.delete(name);
  }

  get size(): number {
    return this.store.size;
  }
}

// Singleton memory store for local dev without KV
let memoryStore: MemoryStore | null = null;
function getMemoryStore(): MemoryStore {
  if (!memoryStore) memoryStore = new MemoryStore();
  return memoryStore;
}

// ============================================================
// KV key helpers (dispatches to KV or in-memory fallback)
// ============================================================

function agentKey(name: string): string {
  return `agent:${name}`;
}

function agentIndexKey(): string {
  return 'agent-index';
}

function getStore(env: Env): { kv: KVNamespace } | { mem: MemoryStore } {
  if (env.AGENT_REGISTRY) return { kv: env.AGENT_REGISTRY };
  return { mem: getMemoryStore() };
}

async function storeGet(env: Env, key: string): Promise<string | null> {
  const s = getStore(env);
  state.kvReads++;
  if ('kv' in s) return s.kv.get(key);
  return s.mem.get(key);
}

async function storePut(env: Env, key: string, value: string): Promise<void> {
  const s = getStore(env);
  state.kvWrites++;
  if ('kv' in s) { await s.kv.put(key, value); return; }
  await s.mem.put(key, value);
}

async function storeDelete(env: Env, key: string): Promise<void> {
  const s = getStore(env);
  if ('kv' in s) { await s.kv.delete(key); return; }
  await s.mem.delete(key);
}

async function addToIndex(env: Env, name: string): Promise<void> {
  const s = getStore(env);
  if ('kv' in s) {
    const raw = await s.kv.get(agentIndexKey());
    const names = raw ? new Set(raw.split(',')) : new Set<string>();
    if (names.has(name)) return;
    names.add(name);
    await s.kv.put(agentIndexKey(), [...names].join(','));
    return;
  }
  await s.mem.addToIndex(name);
}

async function removeFromIndex(env: Env, name: string): Promise<void> {
  const s = getStore(env);
  if ('kv' in s) {
    const raw = await s.kv.get(agentIndexKey());
    if (!raw) return;
    const names = new Set(raw.split(','));
    if (!names.delete(name)) return;
    await s.kv.put(agentIndexKey(), [...names].join(','));
    return;
  }
  await s.mem.removeFromIndex(name);
}

async function listIndex(env: Env): Promise<string[]> {
  const s = getStore(env);
  if ('kv' in s) {
    const raw = await s.kv.get(agentIndexKey());
    if (!raw) return [];
    return raw.split(',').filter(Boolean);
  }
  return s.mem.getIndex();
}

// ============================================================
// HTTP helpers
// ============================================================

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

// ============================================================
// Request body parser
// ============================================================

async function parseBody<T>(request: Request): Promise<{ data: T; error?: Response }> {
  let body: T;
  try {
    body = (await request.json()) as T;
  } catch {
    return { data: null as unknown as T, error: json({ error: 'Invalid JSON body' }, 400) };
  }
  return { data: body };
}

// ============================================================
// Route handlers
// ============================================================

/**
 * GET /api/registry — list all registered agents with status
 */
async function listAgents(env: Env): Promise<Response> {
  const names = await listIndex(env);
  const now = Date.now();
  const agents: (AgentRecord & { status: 'active' | 'stale' })[] = [];

  for (const name of names) {
    const raw = await storeGet(env, agentKey(name));
    if (!raw) {
      await removeFromIndex(env, name);
      continue;
    }

    const record: AgentRecord = JSON.parse(raw);
    const lastSeen = new Date(record.last_seen).getTime();
    const status = now - lastSeen < STALE_AFTER_SECONDS * 1000 ? 'active' : 'stale';

    agents.push({ ...record, status });
  }

  agents.sort((a, b) => new Date(b.last_seen).getTime() - new Date(a.last_seen).getTime());

  return json({
    agentCount: agents.length,
    activeCount: agents.filter((a) => a.status === 'active').length,
    staleCount: agents.filter((a) => a.status === 'stale').length,
    agents,
    conservation: { c: C },
  });
}

/**
 * POST /api/registry/register — register or heartbeat an agent
 */
async function registerAgent(request: Request, env: Env): Promise<Response> {
  const { data: body, error } = await parseBody<RegisterRequest>(request);
  if (error) return error;

  const errors: string[] = [];
  if (!body.name || typeof body.name !== 'string') errors.push('name is required (string)');
  if (!body.role || typeof body.role !== 'string') errors.push('role is required (string)');
  if (!body.url || typeof body.url !== 'string') errors.push('url is required (string)');
  if (errors.length > 0) {
    return json({ error: 'Validation failed', details: errors }, 400);
  }

  const name = body.name.trim();
  const role = body.role.trim();
  const url = body.url.trim();
  const now = new Date().toISOString();

  const existing = await storeGet(env, agentKey(name));
  const isNew = !existing;
  let registeredAt: string;

  if (existing) {
    const existingRecord: AgentRecord = JSON.parse(existing);
    registeredAt = existingRecord.registered_at;
  } else {
    registeredAt = now;
  }

  const record: AgentRecord = {
    name,
    role,
    url,
    last_seen: now,
    registered_at: registeredAt,
    conservation_state: {
      c: C,
      ...(body.conservation_state?.gamma !== undefined ? { gamma: body.conservation_state.gamma } : {}),
      ...(body.conservation_state?.eta !== undefined ? { eta: body.conservation_state.eta } : {}),
    },
    ...(body.version ? { version: body.version } : {}),
  };

  await storePut(env, agentKey(name), JSON.stringify(record));

  if (isNew) {
    await addToIndex(env, name);
  }

  return json({
    ok: true,
    action: isNew ? 'registered' : 'heartbeat',
    agent: record,
  }, isNew ? 201 : 200);
}

/**
 * GET /api/registry/agent/:name — get specific agent
 */
async function getAgent(name: string, env: Env): Promise<Response> {
  const raw = await storeGet(env, agentKey(name));

  if (!raw) {
    return json({ error: 'Agent not found', name }, 404);
  }

  const record: AgentRecord = JSON.parse(raw);
  const now = Date.now();
  const lastSeen = new Date(record.last_seen).getTime();
  const status = now - lastSeen < STALE_AFTER_SECONDS * 1000 ? 'active' : 'stale';

  return json({ agent: { ...record, status } });
}

/**
 * GET /api/status — worker health (lightweight, sync)
 */
function getStatus(env: Env): Response {
  const status = {
    name: env.AGENT_NAME || 'fleet-registry-worker',
    role: env.AGENT_ROLE || 'registry',
    version: VERSION,
    uptime: Math.floor((Date.now() - state.startTime) / 1000),
    lastGc: state.lastGc,
    kvReads: state.kvReads,
    kvWrites: state.kvWrites,
    conservation: `γ + η = C, C = log₂(3) ≈ ${C.toFixed(4)}`,
  };

  return json(status);
}

/**
 * GET /api/status/verbose — full health with agent count
 */
async function getStatusVerbose(env: Env): Promise<Response> {
  const names = await listIndex(env);
  const status = {
    name: env.AGENT_NAME || 'fleet-registry-worker',
    role: env.AGENT_ROLE || 'registry',
    version: VERSION,
    uptime: Math.floor((Date.now() - state.startTime) / 1000),
    registeredAgentCount: names.length,
    lastGc: state.lastGc,
    kvReads: state.kvReads,
    kvWrites: state.kvWrites,
    conservation: `γ + η = C, C = log₂(3) ≈ ${C.toFixed(4)}`,
    endpoints: [
      'GET  /api/registry              — list all registered agents',
      'POST /api/registry/register     — register or heartbeat an agent',
      'GET  /api/registry/agent/:name  — get specific agent',
      'GET  /api/status                — worker health',
      'GET  /api/status/verbose        — full health with agent count',
      'GET  /                          — root info',
    ],
  };
  return json(status);
}

// ============================================================
// Router
// ============================================================

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    // CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }

    try {
      // --- Routes ---

      // GET /api/registry — list all registered agents
      if (method === 'GET' && pathname === '/api/registry') {
        return await listAgents(env);
      }

      // POST /api/registry/register — register or heartbeat
      if (method === 'POST' && pathname === '/api/registry/register') {
        return await registerAgent(request, env);
      }

      // GET /api/registry/agent/:name — get specific agent
      const agentMatch = pathname.match(/^\/api\/registry\/agent\/(.+)$/);
      if (method === 'GET' && agentMatch) {
        return await getAgent(decodeURIComponent(agentMatch[1]), env);
      }

      // GET /api/status — worker health
      if (method === 'GET' && pathname === '/api/status') {
        return getStatus(env);
      }

      // GET /api/status/verbose — detailed health
      if (method === 'GET' && pathname === '/api/status/verbose') {
        return await getStatusVerbose(env);
      }

      // Root
      if (method === 'GET' && (pathname === '/' || pathname === '')) {
        return json({
          name: 'fleet-registry-worker',
          version: VERSION,
          description: 'Agent self-registration registry for the Ternary Fleet',
          endpoints: [
            'GET  /api/registry',
            'POST /api/registry/register',
            'GET  /api/registry/agent/:name',
            'GET  /api/status',
            'GET  /api/status/verbose',
          ],
          conservation: `γ + η = C, C = log₂(3) ≈ ${C.toFixed(4)}`,
        });
      }

      return json({ error: 'Not found', path: pathname }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return json({ error: message, version: VERSION }, 500);
    }
  },

  /** Cron: stale agent cleanup every 15 minutes */
  async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    switch (event.cron) {
      case '*/15 * * * *':
        await evictStaleAgents(env);
        break;
    }
  },
};

/**
 * Evict agents whose last_seen is more than STALE_AFTER_SECONDS old.
 * Called by cron trigger.
 */
async function evictStaleAgents(env: Env): Promise<void> {
  const names = await listIndex(env);
  const now = Date.now();
  let evicted = 0;

  for (const name of names) {
    const raw = await storeGet(env, agentKey(name));
    if (!raw) {
      await removeFromIndex(env, name);
      evicted++;
      continue;
    }

    const record: AgentRecord = JSON.parse(raw);
    const lastSeen = new Date(record.last_seen).getTime();

    if (now - lastSeen > STALE_AFTER_SECONDS * 1000) {
      await storeDelete(env, agentKey(name));
      await removeFromIndex(env, name);
      evicted++;
    }
  }

  state.lastGc = new Date().toISOString();
  console.log(`[GC] Evicted ${evicted} stale agent(s)`);
}
