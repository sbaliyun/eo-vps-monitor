import type { AppServices } from '../platform/context';
import { isSupabaseBinding, MissingSupabaseRpc, type SupabaseBinding } from '../platform/supabase';
import { readLiveEntries } from '../store/live';
import type { CoreDoc } from '../store/types';
import type { PolicyClients, SupabaseUsage } from '../utils/capacity-estimate';

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// The RPC runs in UTC. Reject invalid dates that Date.parse would roll into the next month.
function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function parseSupabaseUsage(value: unknown): SupabaseUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'unavailable' };
  const { database_bytes, history_bytes, documents_bytes, last_cleanup_at, last_deleted, measured_at } = value as Record<string, unknown>;
  if (!isCount(database_bytes) || !isCount(history_bytes) || !isCount(documents_bytes) || !isCount(last_deleted) ||
      !isUtcTimestamp(measured_at) || !(last_cleanup_at === null || isUtcTimestamp(last_cleanup_at))) {
    return { status: 'unavailable' };
  }
  return { status: 'ok', database_bytes, history_bytes, documents_bytes, last_cleanup_at, last_deleted, measured_at };
}

async function readUsage(binding: SupabaseBinding): Promise<SupabaseUsage> {
  try {
    return parseSupabaseUsage(await binding.rpc('eo_monitor_capacity', {}));
  } catch (error) {
    return { status: error instanceof MissingSupabaseRpc ? 'missing' : 'unavailable' };
  }
}

async function readPolicyClients(app: AppServices, core: CoreDoc): Promise<PolicyClients> {
  const entries = await readLiveEntries(app, core, 0).catch(() => null);
  const counts = { inline: 0, separate: 0, unknown: 0 };
  for (const { uuid } of core.clients) {
    const inline = entries?.get(uuid)?.inline_policy;
    if (inline === true) counts.inline++;
    else if (inline === false) counts.separate++;
    else counts.unknown++;
  }
  return counts;
}

export interface SupabaseCapacity {
  policy_clients: PolicyClients;
  supabase_usage: SupabaseUsage;
}

export async function readSupabaseCapacity(app: AppServices, core: CoreDoc): Promise<SupabaseCapacity> {
  const binding = app.env.MONITOR_KV;
  if (!isSupabaseBinding(binding)) {
    return { policy_clients: { inline: 0, separate: 0, unknown: core.clients.length }, supabase_usage: { status: 'unavailable' } };
  }
  const [policy_clients, supabase_usage] = await Promise.all([readPolicyClients(app, core), readUsage(binding)]);
  return { policy_clients, supabase_usage };
}
