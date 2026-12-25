/**
 * Shared, dependency-free model for the admin endpoint and unsaved form edits.
 * A report is one request even when it contains multiple samples.
 */
export type ResourceKey = 'function_requests' | 'kv_reads' | 'kv_writes' | 'kv_storage_bytes'
  | 'monitor_reports' | 'policy_requests' | 'viewer_polls' | 'history_points' | 'ping_points';

export interface ResourceEstimate {
  key: ResourceKey;
  period: 'day' | 'retained';
  typical: number;
  peak: number;
  /** Unknown agents may fetch policy separately. This is not a billing ceiling. */
  typicalMax?: number;
  peakMax?: number;
  estimate: 'estimate' | 'lower_bound';
  notes: string[];
}

export interface PolicyClients {
  inline: number;
  separate: number;
  unknown: number;
}

export type SupabaseUsage = { status: 'missing' | 'unavailable' } | {
  status: 'ok';
  database_bytes: number;
  history_bytes: number;
  documents_bytes: number;
  last_cleanup_at: string | null;
  last_deleted: number;
  measured_at: string;
};

export interface CapacityResourceInput {
  backend?: 'supabase' | 'kv';
  policyClients?: PolicyClients;
  recordEnabled?: boolean;
  clientCount: number;
  pingTasksPerClient: number;
  websiteMonitorCount: number;
  websiteEdgeChecksPerDay: number;
  activeSecondsPerDay: number;
  activeIntervalSec: number;
  idleIntervalSec: number;
  recordIntervalSec: number;
  pingIntervalSec: number;
  retentionHours: number;
}

const DAY = 86_400;
const BYTES_PER_POINT = 18 * 7;
const BYTES_PER_PING_POINT = 16;

// The HTTP reporter checks deadlines only at sample time.
function cadence(seconds: number, sample: number): number {
  return Math.ceil(seconds / sample) * sample;
}

function scenario(input: CapacityResourceInput, activeSeconds: number) {
  const n = Math.max(0, input.clientCount);
  const active = Math.max(0, Math.min(DAY, activeSeconds));
  const idle = DAY - active;
  const activeInterval = Math.max(3, input.activeIntervalSec);
  const idleInterval = cadence(Math.max(60, input.idleIntervalSec), 60);
  const reports = Math.ceil(n * (active / activeInterval + idle / idleInterval));
  const perAgentPolicies = active / cadence(30, activeInterval) + idle / Math.min(idleInterval, 180);
  const separate = Math.min(n, Math.max(0, input.policyClients?.separate ?? 0));
  const inline = Math.min(n - separate, Math.max(0, input.policyClients?.inline ?? 0));
  const policies = Math.ceil(separate * perAgentPolicies);
  const maxPolicies = Math.ceil((n - inline) * perAgentPolicies);
  const viewerPolls = Math.ceil(active / activeInterval);
  const recordInterval = Math.max(30, input.recordIntervalSec);
  const pingInterval = Math.max(60, input.pingIntervalSec);
  const recording = input.recordEnabled !== false;
  // appendRecords accepts timestamps within 5% of the interval (at most 5 s).
  const minGap = recordInterval - Math.min(recordInterval * 0.05, 5);
  const historyPoints = recording ? Math.ceil(n * (
    active / cadence(minGap, activeInterval) + idle / cadence(minGap, 60)
  )) : 0;
  const pingPoints = recording ? Math.ceil(n * input.pingTasksPerClient * DAY / pingInterval) : 0;
  return {
    reports, policies, maxPolicies, viewerPolls, historyPoints, pingPoints,
    functionRequests: reports + viewerPolls + policies,
    maxFunctionRequests: reports + viewerPolls + maxPolicies,
  };
}

export function estimateKvStorageBytes(input: CapacityResourceInput): number {
  const n = Math.max(0, input.clientCount);
  const finePoints = Math.min(1200, (4 * 3600) / Math.max(30, input.recordIntervalSec));
  const coarsePoints = (Math.min(72, Math.max(1, input.retentionHours)) * 3600) / 600;
  const pingPoints = input.pingTasksPerClient * ((4 * 3600) / Math.max(60, input.pingIntervalSec) + coarsePoints);
  const perNode = input.recordEnabled === false ? 0
    : (finePoints + coarsePoints) * BYTES_PER_POINT + pingPoints * BYTES_PER_PING_POINT + 2048;
  const live = n * 1500;
  const core = 20_000 + n * 800 + input.websiteMonitorCount * 600;
  const websites = input.websiteMonitorCount * 8_000;
  return Math.ceil(n * perNode + live + core + websites + 100_000);
}

function kvOperations(input: CapacityResourceInput, usage: ReturnType<typeof scenario>, active: number) {
  const maintenanceRuns = 1440;
  const historyWrites = Math.min(usage.reports, Math.max(usage.historyPoints, usage.pingPoints));
  return {
    historyWrites,
    writes: Math.ceil(usage.reports + historyWrites + active / 60 + maintenanceRuns * 2 + input.websiteEdgeChecksPerDay / 2),
    reads: Math.ceil(usage.reports * 1.3 + historyWrites + usage.viewerPolls * 0.6 + maintenanceRuns * 3),
  };
}

export function buildResourceEstimates(input: CapacityResourceInput) {
  const typical = scenario(input, input.activeSecondsPerDay);
  const peak = scenario(input, DAY);
  const supabase = input.backend === 'supabase';
  const resources: ResourceEstimate[] = [{
    key: 'function_requests', period: 'day', typical: typical.functionRequests, peak: peak.functionRequests,
    ...(supabase ? { typicalMax: typical.maxFunctionRequests, peakMax: peak.maxFunctionRequests } : {}),
    estimate: supabase ? 'estimate' : 'lower_bound',
    notes: [supabase
      ? '合计节点上报、单独拉取策略和一名访客的实时轮询。启动、重试、后台操作和额外访客另计。'
      : '按全部 Agent 随上报接收策略和一名访客轮询估算。启动、回退、旧版策略请求及后台操作另计。'],
  }];
  const common = {
    resource_estimates: resources,
    monitor_reports_per_day: typical.reports,
    agent_policy_requests_per_day: typical.policies,
    estimated_function_requests_per_day: typical.functionRequests,
    estimated_function_requests_peak_per_day: peak.functionRequests,
  };
  if (supabase) {
    resources.push(
      { key: 'monitor_reports', period: 'day', typical: typical.reports, peak: peak.reports, estimate: 'estimate',
        notes: ['按所有节点在线估算。空闲时每分钟采样一次，到达上报间隔后整批发送，只计一次请求。'] },
      { key: 'policy_requests', period: 'day', typical: typical.policies, peak: peak.policies, estimate: 'estimate',
        typicalMax: typical.maxPolicies, peakMax: peak.maxPolicies,
        notes: ['根据最近一次上报的策略模式估算。未识别的节点分别按随上报接收和单独拉取计算两个端点。'] },
      { key: 'viewer_polls', period: 'day', typical: typical.viewerPolls, peak: peak.viewerPolls, estimate: 'estimate',
        notes: ['按一名访客在实时面板的轮询间隔估算，不含首次加载、详情页和其他访客。'] },
      { key: 'history_points', period: 'day', typical: typical.historyPoints, peak: peak.historyPoints, estimate: 'estimate',
        notes: ['按采样间隔和历史记录间隔估算节点明细点，不含聚合和 GPU 快照。一批上报可写入多个点。'] },
      { key: 'ping_points', period: 'day', typical: typical.pingPoints, peak: peak.pingPoints, estimate: 'estimate',
        notes: ['按各节点分配的 Ping 任务数和探测间隔估算，不含聚合。'] },
    );
    return { ...common, estimated_function_requests_max_per_day: typical.maxFunctionRequests };
  }

  const kv = kvOperations(input, typical, input.activeSecondsPerDay);
  const peakKv = kvOperations(input, peak, DAY);
  const storage = estimateKvStorageBytes(input);
  resources.push(
    { key: 'kv_reads', period: 'day', typical: kv.reads, peak: peakKv.reads, estimate: 'estimate',
      notes: ['实例内有短时缓存，实际读取次数与访问分布有关。'] },
    { key: 'kv_writes', period: 'day', typical: kv.writes, peak: peakKv.writes, estimate: 'estimate',
      notes: ['按上报写入实时分片、历史记录写入与每分钟维护估算。'] },
    { key: 'kv_storage_bytes', period: 'retained', typical: storage, peak: storage, estimate: 'estimate',
      notes: ['按保留时长估算节点历史、实时分片与配置文档，不含关闭记录前留存的历史。'] },
  );
  return {
    ...common,
    legacy_agent_policy_requests_per_day: typical.maxPolicies,
    estimated_kv_writes_per_day: kv.writes,
    estimated_kv_reads_per_day: kv.reads,
    estimated_history_writes_per_day: kv.historyWrites,
    estimated_storage_bytes: storage,
  };
}
