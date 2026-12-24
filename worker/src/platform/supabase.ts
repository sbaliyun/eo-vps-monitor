import { readEnvString, type AppEnv } from './env.ts';
import { type EdgeOneKvBinding, KvUnavailableError } from './kv.ts';

export class MissingSupabaseRpc extends KvUnavailableError {}

export interface SupabaseBinding extends EdgeOneKvBinding {
  readonly backend: 'supabase';
  rpc<T>(name: string, args: Record<string, unknown>): Promise<T>;
}

export function isSupabaseBinding(value: unknown): value is SupabaseBinding {
  const candidate = value as Partial<SupabaseBinding> | null;
  return candidate?.backend === 'supabase' && typeof candidate.rpc === 'function';
}

function projectOrigin(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' &&
      !url.search && !url.hash) return url.origin;
  } catch { /* Do not forward URL parser errors containing configuration. */ }
  throw new KvUnavailableError('SUPABASE_URL 必须是项目的 HTTPS 根地址');
}

// Reject accidentally configured publishable/anon keys early. The API gateway
// authenticates the secret. The legacy JWT role check only diagnoses bad config.
function serviceHeaders(secret: string): Record<string, string> {
  const headers = { apikey: secret, 'Content-Type': 'application/json', Accept: 'application/json' };
  if (/^sb_secret_[A-Za-z0-9_-]+$/.test(secret)) return headers;
  const parts = secret.split('.');
  if (parts.length === 3 && parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) {
    try {
      const claims = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (claims?.role === 'service_role') return { ...headers, Authorization: 'Bearer ' + secret };
    } catch { /* Keep key material out of error messages. */ }
  }
  throw new KvUnavailableError('SUPABASE_SECRET_KEY 需要服务端 Secret key 或旧版 service_role 密钥');
}

type PendingRead = {
  key: string;
  resolve: (value: string | null) => void;
  reject: (error: unknown) => void;
};

function makeBinding(origin: string, secret: string): SupabaseBinding {
  const headers = serviceHeaders(secret);

  async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    if (!/^eo_monitor_[a-z0-9_]+$/.test(name)) throw new KvUnavailableError('无效的监控 RPC 名称');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(origin + '/rest/v1/rpc/' + name, {
        method: 'POST', headers, body: JSON.stringify(args),
        redirect: 'error', signal: controller.signal,
      });
      if (!response.ok) {
        // PostgREST errors can include an entire failing row, including tokens.
        // Only an absent PostgREST function permits the pre-migration read path.
        if (response.status === 404) {
          const body = await response.json().catch(() => null) as { code?: string } | null;
          if (body?.code === 'PGRST202') throw new MissingSupabaseRpc('Supabase RPC ' + name + ' 未安装');
        } else {
          await response.body?.cancel().catch(() => {});
        }
        throw new KvUnavailableError('Supabase RPC ' + name + ' 失败 (HTTP ' + response.status + ')');
      }
      return await response.json() as T;
    } catch (error) {
      if (error instanceof KvUnavailableError) throw error;
      const reason = controller.signal.aborted ? '超时' : '连接失败或响应无效';
      throw new KvUnavailableError('Supabase RPC ' + name + ' ' + reason);
    } finally {
      clearTimeout(timer);
    }
  }

  // Promise.all reads such as the live snapshot use one HTTP request for up to
  // 128 keys. Each binding has its own queue so projects never share results.
  let pending: PendingRead[] = [];
  async function flush() {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    const keys = new Set(batch.map(read => read.key));
    try {
      const result = await rpc<Record<string, string>>('eo_monitor_get_many', { p_keys: [...keys] });
      if (!result || Array.isArray(result) || typeof result !== 'object' ||
        Object.keys(result).some(key => !keys.has(key) || typeof result[key] !== 'string')) {
        throw new KvUnavailableError('Supabase 读取结果格式错误');
      }
      for (const read of batch) read.resolve(Object.hasOwn(result, read.key) ? result[read.key] : null);
    } catch (error) {
      for (const read of batch) read.reject(error);
    }
  }

  return {
    backend: 'supabase',
    rpc,
    async get(key, options) {
      const value = await new Promise<string | null>((resolve, reject) => {
        if (!pending.length) queueMicrotask(() => { void flush(); });
        pending.push({ key, resolve, reject });
        if (pending.length >= 128) void flush();
      });
      if (value === null) return null;
      switch (options?.type) {
        case 'json':
          try { return JSON.parse(value); }
          catch { throw new KvUnavailableError('Supabase 文档 JSON 无效'); }
        case 'arrayBuffer': return new TextEncoder().encode(value).buffer;
        case 'stream': return new Response(value).body;
        default: return value;
      }
    },
    async put(key, value) {
      const saved = await rpc<boolean>('eo_monitor_put', { p_key: key, p_value: value });
      if (saved !== true) throw new KvUnavailableError('Supabase 未确认写入，可能已有更新的心跳');
    },
    async delete(key) {
      const deleted = await rpc<boolean>('eo_monitor_delete', { p_key: key });
      if (deleted !== true) throw new KvUnavailableError('Supabase 未确认删除');
    },
  };
}

let last: { origin: string; secret: string; binding: SupabaseBinding } | undefined;

export function createSupabaseBinding(env: AppEnv): SupabaseBinding {
  const origin = projectOrigin(readEnvString(env, 'SUPABASE_URL'));
  const secret = readEnvString(env, 'SUPABASE_SECRET_KEY');
  // KvSession scopes its short-lived module cache by binding identity.
  if (last?.origin === origin && last.secret === secret) return last.binding;
  const binding = makeBinding(origin, secret);
  last = { origin, secret, binding };
  return binding;
}
