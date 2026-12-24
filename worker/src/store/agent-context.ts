import type { SupabaseBinding } from '../platform/supabase';
import { KvUnavailableError } from '../platform/kv';
import type { CoreDoc, LiveEntry, StoredClient } from './types';

export type AgentMode = 'policy' | 'inline' | 'report' | 'basic' | 'ping';
export type AgentClient = Pick<StoredClient, 'uuid' | 'name' | 'traffic_reset_day'>;
type Candidate = Pick<StoredClient, 'uuid' | 'name' | 'sort_order' | 'hidden' | 'seed'> & { ssl?: boolean };
type AgentSnapshot = {
  viewers_until?: number;
  heartbeat?: Pick<LiveEntry, 'm' | 'h'>;
  ping_ids?: number[];
  rule_ids?: number[];
  ssl_revisions?: Record<string, string>;
};

// A scoped read must never be written back as core or used for maintenance.
export type AgentConfig = Pick<CoreDoc, 'settings' | 'websites' | 'ping_tasks' | 'load_notifications'> & {
  clients: Candidate[];
  snapshot?: AgentSnapshot;
};
export type AgentAuth = { core: AgentConfig; client: AgentClient };

interface Projection extends AgentSnapshot {
  client: AgentClient;
  settings?: CoreDoc['settings'];
  websites?: CoreDoc['websites'];
  ping_tasks?: CoreDoc['ping_tasks'];
  load_notifications?: CoreDoc['load_notifications'];
  routing?: [string, string, number, string | null, boolean][];
}

export async function readAgentContext(binding: SupabaseBinding, hash: string, mode: AgentMode): Promise<AgentAuth | null> {
  const row = await binding.rpc<Projection | null>('eo_monitor_agent_context', { p_hash: hash, p_mode: mode });
  if (row === null) return null;
  const report = mode === 'inline' || mode === 'report';
  const policy = mode === 'inline' || mode === 'policy';
  if (!row?.client?.uuid || typeof row.client.uuid !== 'string' ||
      (mode !== 'basic' && (!row.settings || !Array.isArray(row.ping_tasks))) ||
      ((report || policy) && !Array.isArray(row.websites)) ||
      (policy && (!Array.isArray(row.routing) || !Number.isFinite(row.viewers_until))) ||
      (report && (!row.heartbeat || !Array.isArray(row.ping_ids) ||
        !Array.isArray(row.rule_ids) || !Array.isArray(row.load_notifications)))) {
    throw new KvUnavailableError('Supabase Agent 配置无效');
  }
  const { client, routing, settings, websites, ping_tasks, load_notifications, ...snapshot } = row;
  const clients = (routing ?? []).map(([uuid, name, sort_order, region, ssl]) => ({
    uuid, name, sort_order, hidden: false, ssl, seed: { region: region || '' },
  }));
  return { client, core: {
    clients, snapshot, settings: settings ?? {}, websites: websites ?? [],
    ping_tasks: ping_tasks ?? [], load_notifications: load_notifications ?? [],
  } };
}
