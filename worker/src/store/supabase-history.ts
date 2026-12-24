import type { LoadMetricWindowStats } from '../db/types';
import { edgeOneKvKey, KvUnavailableError } from '../platform/kv';
import type { SupabaseBinding } from '../platform/supabase';
import { COARSE_STEP_SEC, emptyNodeDoc, nodeKey, normalizeNodeDoc, RECORD_FIELDS } from './history';
import type { GpuSeries, NodeDoc, PingSeries, StoredLoadNotification } from './types';

export type HistoryQuery =
  | { mode: 'all' }
  | { mode: 'recent'; limit: number }
  | { mode: 'load'; since: number; until: number }
  | { mode: 'gpu'; since: number; until: number; limit: number }
  | { mode: 'ping'; since: number; until?: number; ids: number[] };

export interface HistoryWrite {
  nowMs: number;
  retentionHours: number;
  pingRetentionHours: number;
  pingTaskIds: number[];
  rules: StoredLoadNotification[];
}

export type HistoryMutation<T> = (doc: NodeDoc, previous: Record<string, LoadMetricWindowStats>) => Promise<T>;

type Row =
  | ['fine', number, number, (number | null)[]]
  | ['coarse', number, number, (number | null)[]]
  | ['ping' | 'ping_coarse', number, number, number]
  | ['gpu', number, number, GpuSeries['d'][number]];

interface Snapshot {
  version?: string;
  head?: NodeDoc & { _history?: number; _keep?: number; _keep_ping?: number };
  rows?: Row[];
  stats?: Record<string, LoadMetricWindowStats>;
}

export async function readSupabaseHistory(
  binding: SupabaseBinding, uuid: string, nowMs: number, query: HistoryQuery,
): Promise<NodeDoc> {
  const { head, rows } = await binding.rpc<Snapshot>('eo_monitor_history_read', {
    p_key: edgeOneKvKey(nodeKey(uuid)), p_now: Math.floor(nowMs / 1000), p_query: query,
  });
  // Imported EdgeOne documents are readable before the next agent report.
  if (head?._history !== 1) return normalizeNodeDoc(uuid, head ?? null);
  const doc = emptyNodeDoc(uuid);
  doc.last_time = head.last_time;
  if (head.acc && head.acc.start + (head._keep ?? 259200) >= Math.floor(nowMs / 1000)) doc.acc = head.acc;
  doc.load_alerts = head.load_alerts;
  doc.ping_last = head.ping_last;
  for (const [kind, id, time, value] of rows ?? []) {
    if (kind === 'gpu') {
      doc.gpu.t.push(time);
      doc.gpu.d.push(value);
    } else if (kind === 'fine' || kind === 'coarse') {
      doc[kind].t.push(time);
      doc[kind].v.forEach((column, index) => column.push(value[index] ?? null));
    } else {
      const series = doc[kind][id] ??= { t: [], v: [] };
      series.t.push(time);
      series.v.push(value);
    }
  }
  return doc;
}

// The checkpoint holds a single open 10-minute bucket per metric/task plus
// the latest GPU snapshot for change detection. Never copy the chart history.
function delta(doc: NodeDoc, options: HistoryWrite, imported: boolean, lastGpu: number) {
  const rows: Row[] = [];
  for (const kind of ['fine', 'coarse'] as const) {
    const series = doc[kind];
    series.t.forEach((time, i) => rows.push([kind, 0, time, series.v.map(column => column[i])]));
  }
  doc.gpu.t.forEach((time, i) => {
    if (time > lastGpu) rows.push(['gpu', 0, time, doc.gpu.d[i]]);
  });
  const ping_coarse: Record<string, PingSeries> = {};
  const ping_last: Record<string, number> = {};
  for (const task of options.pingTaskIds) {
    const points = doc.ping[task];
    const buckets = doc.ping_coarse[task];
    if (doc.ping_last[task]) ping_last[task] = doc.ping_last[task];
    if (buckets?.t.length) ping_coarse[task] = { t: buckets.t.slice(-1), v: buckets.v.slice(-1) };
    if (!imported && !points?.t.length) continue;
    points?.t.forEach((time, i) => rows.push(['ping', task, time, points.v[i]]));
    const firstBucket = Math.floor((points?.t[0] ?? 0) / COARSE_STEP_SEC) * COARSE_STEP_SEC;
    buckets?.t.forEach((time, i) => {
      if (imported || time >= firstBucket) rows.push(['ping_coarse', task, time, buckets.v[i]]);
    });
  }
  const head = {
    _history: 1, _import: imported, uuid: doc.uuid, last_time: doc.last_time,
    _keep: options.retentionHours * 3600, _keep_ping: options.pingRetentionHours * 3600,
    acc: doc.acc, load_alerts: doc.load_alerts, ping_last, ping_coarse,
    gpu: { t: doc.gpu.t.slice(-1), d: doc.gpu.d.slice(-1) },
  };
  return { p_rows: rows, p_head: head };
}

export async function mutateSupabaseHistory<T>(
  binding: SupabaseBinding, uuid: string, options: HistoryWrite, mutate: HistoryMutation<T>,
): Promise<T> {
  const p_key = edgeOneKvKey(nodeKey(uuid));
  const p_now = Math.floor(options.nowMs / 1000);
  const rules = options.rules.map(({ id, interval_min, metric, threshold }) => ({
    id, threshold: Number(threshold ?? 80),
    since: Math.ceil(options.nowMs / 1000 - Math.max(1, Number(interval_min || 15)) * 60),
    field: RECORD_FIELDS.indexOf(metric),
    total: metric === 'disk' || metric === 'ram' ? RECORD_FIELDS.indexOf(`${metric}_total`) : null,
  }));
  let sent: Record<string, number> = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    const { head, version, stats } = await binding.rpc<Snapshot>('eo_monitor_history_read', {
      p_key, p_now, p_query: { mode: 'ingest', rules },
    });
    if (!head && attempt > 0) throw new KvUnavailableError('节点历史已清空');
    const imported = Boolean(head && head._history !== 1);
    const keep = options.retentionHours * 3600;
    const keepPing = options.pingRetentionHours * 3600;
    const reconfigure = head && !imported && (
      keep < (head._keep ?? 259200) || keepPing < (head._keep_ping ?? 259200) ||
      Object.keys(head.ping_last).some(id => !options.pingTaskIds.includes(Number(id)))
    );
    const doc = normalizeNodeDoc(uuid, head ?? null);
    if (doc.acc && doc.acc.start + (head?._keep ?? keep) < p_now) doc.acc = null;
    const lastGpu = imported ? -1 : doc.gpu.t.at(-1) ?? -1;
    // Do not notify twice when retrying this request after a concurrent write.
    for (const [id, time] of Object.entries(sent)) {
      doc.load_alerts[id] = Math.max(time, doc.load_alerts[id] || 0);
    }
    const result = await mutate(doc, stats ?? {});
    sent = doc.load_alerts;
    const saved = await binding.rpc<boolean>('eo_monitor_history_append', {
      p_key, p_now, p_version: version ?? null, ...delta(doc, options, imported, lastGpu),
      p_keep: keep, p_keep_ping: keepPing, p_tasks: reconfigure ? options.pingTaskIds : null,
    });
    if (saved === true) return result;
    if (saved !== false) break;
  }
  throw new KvUnavailableError('Supabase 未确认历史更新');
}
