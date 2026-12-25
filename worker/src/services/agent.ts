/**
 * Agent 接入：鉴权、策略下发、上报入库。
 *
 * 本版本的 Agent 以 HTTP 模式工作：
 *  - GET  /api/clients/policy：拉取上报间隔、Ping 任务、网站探测任务；
 *    有人在看实时面板时返回 mode=active，Agent 切换为高频上报；
 *  - POST /api/clients/report：上报指标（空闲时批量）。
 */

import type { AppServices } from '../platform/context';
import { SubrequestBudgetExceeded } from '../platform/context';
import type { MonitorRecord, PingTask, WebsiteCheckInput } from '../db/types';
import type { AgentMeta, LiveEntry, StoredWebsiteMonitor } from '../store/types';
import { isSupabaseBinding, MissingSupabaseRpc } from '../platform/supabase';
import { readAgentContext, type AgentAuth, type AgentClient, type AgentConfig, type AgentMode } from '../store/agent-context';
import { adminSettingsOf, readCore } from '../store/core';
import { nodeLiveKey, readLiveEntries, readViewersUntil, viewerTtlMs, writeLiveEntry } from '../store/live';
import { appendGpuSnapshot, appendPingResults, appendRecords, loadMetricWindowStats, mutateNodeDoc } from '../store/history';
import { applySslObservation, applyWebsiteCheck, isHttpsMonitor, mutateWebsites, type SslObservation, type WebsiteIdentity } from '../store/websites';
import { normalizeMonitorReport, toMonitorRecord, type MonitorReportPayload } from '../utils/monitor-report';
import { compactLiveReport } from '../utils/live-report-state';
import { isPublicIpAddress } from '../utils/request-ip';
import { hashAgentToken, isAgentTokenShape } from '../utils/client';
import { buildIpChangeNotification, buildLoadNotification } from '../utils/notification-templates';
import { MAX_PING_VALUE_MS, PING_LOSS_VALUE } from '../utils/ping-result';
import { notificationCost, queueAudit, sendNotification } from './notify';

const HTTP_LIVE_TTL_FALLBACK_MS = 180_000;
const HTTP_LIVE_TTL_MAX_MS = 24 * 60 * 60 * 1000;
const EDGEONE_KV_CACHE_MAX_MS = 60_000;
const EDGEONE_REPORT_SCHEDULING_MARGIN_MS = 30_000;
const TOKEN_USAGE_REFRESH_MS = 15 * 60_000;
const MAX_REPORTS_PER_BATCH = 300;
const METRIC_LABELS: Record<string, string> = { cpu: 'CPU', ram: '内存', load: '负载', disk: '磁盘', temp: '温度' };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------

export async function authenticateAgent(app: AppServices, token: string, mode: AgentMode): Promise<AgentAuth | null> {
  if (!token || !isAgentTokenShape(token)) return null;
  const hash = await hashAgentToken(token);
  const binding = app.env.MONITOR_KV;
  if (isSupabaseBinding(binding)) {
    try {
      return await readAgentContext(binding, hash, mode);
    } catch (error) {
      // Older Supabase deployments still authenticate against the full core.
      if (!(error instanceof MissingSupabaseRpc)) throw error;
    }
  }
  let core = await readCore(app);
  let client = core.clients.find(item => item.token_hash === hash) ?? null;
  if (!client && app.kv.peek('core') === undefined) {
    // 模块缓存可能早于刚刚创建的节点：强制读一次 KV 再判定。
    core = await readCore(app, 0);
    client = core.clients.find(item => item.token_hash === hash) ?? null;
  }
  return client ? { core, client } : null;
}

// ---------------------------------------------------------------------------
// 策略
// ---------------------------------------------------------------------------

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function pingTasksForClient(core: AgentConfig, uuid: string, intervalSec: number): PingTask[] {
  return core.ping_tasks
    .filter(task => task.all_clients || task.clients.includes(uuid))
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || (a.id ?? 0) - (b.id ?? 0))
    .map(task => ({ ...task, interval_sec: intervalSec }));
}

/** 与原 cfm_agent_website_probe_tasks 相同的分配规则。 */
export function websiteProbeTasksForClient(core: AgentConfig, uuid: string, regions: Map<string, string>, limit = 20): StoredWebsiteMonitor[] {
  const visibleClients = core.clients
    .filter(client => !client.hidden)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name) || a.uuid.localeCompare(b.uuid));
  const selected: StoredWebsiteMonitor[] = [];
  for (const monitor of core.websites) {
    if (!monitor.enabled) continue;
    if (monitor.agent_probe_mode === 'selected') {
      if (monitor.agent_probe_clients.includes(uuid)) selected.push(monitor);
      continue;
    }
    if (monitor.agent_probe_mode !== 'country_auto') continue;
    const seenRegions = new Set<string>();
    visibleClients.forEach((client, index) => {
      const regionKey = regions.get(client.uuid) || client.uuid;
      const firstInRegion = !seenRegions.has(regionKey);
      seenRegions.add(regionKey);
      if (client.uuid === uuid && firstInRegion && index + 1 <= monitor.agent_probe_limit) selected.push(monitor);
    });
  }
  return selected
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id)
    .slice(0, limit);
}

export const SSL_CERT_FEATURE = 'ssl_cert';
/** 证书检查频率：证书按天计，每小时一次足够。 */
export const SSL_PROBE_INTERVAL_SEC = 3600;

/**
 * 负责检查 HTTPS 证书的节点。ssl_probe_client 为 off 时关闭，为节点 UUID 时固定该节点，
 * 为 auto（默认）时选排序最前、在线且声明支持 ssl_cert 的节点。
 */
export function sslProbeClientUuid(core: AgentConfig, entries: Map<string, LiveEntry>, now: number): string | null {
  const setting = String(adminSettingsOf(core).ssl_probe_client || 'auto').trim();
  if (setting === 'off') return null;
  if (setting !== 'auto' && core.snapshot) return setting;
  if (setting !== 'auto') return core.clients.some(client => client.uuid === setting) ? setting : null;
  const candidates = [...core.clients]
    .filter(client => !client.hidden)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name) || a.uuid.localeCompare(b.uuid));
  for (const client of candidates) {
    if (client.ssl) return client.uuid;
    const entry = entries.get(client.uuid);
    if (entry && entry.exp > now && entry.m?.features?.includes(SSL_CERT_FEATURE)) return client.uuid;
  }
  return null;
}

async function pingPolicyVersion(tasks: PingTask[], intervalSec: number): Promise<string> {
  const digestInput = JSON.stringify({
    interval_sec: intervalSec,
    tasks: tasks.map(task => ({
      id: task.id,
      name: task.name,
      type: task.type,
      target: task.target,
      interval_sec: task.interval_sec,
      all_clients: task.all_clients,
      clients: [...task.clients].sort(),
    })),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digestInput));
  return Array.from(new Uint8Array(digest)).slice(0, 8).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildAgentPolicy(app: AppServices, core: AgentConfig, client: AgentClient) {
  const settings = adminSettingsOf(core);
  const now = app.now();
  const activeIntervalSec = boundedInt(settings.live_poll_active_interval_sec, 10, 3, 300);
  const idleIntervalSec = boundedInt(settings.live_poll_idle_interval_sec, 180, 60, 3600);
  const viewerTtlSec = Math.floor(viewerTtlMs(settings) / 1000);
  const pingIntervalSec = boundedInt(settings.ping_record_persist_interval_sec, 120, 60, 3600);
  const viewersUntil = core.snapshot?.viewers_until ?? await readViewersUntil(app, 10_000);
  const active = viewersUntil > now;
  const pingTasks = pingTasksForClient(core, client.uuid, pingIntervalSec);
  const hasProbeMonitors = core.websites.some(monitor => monitor.enabled && monitor.agent_probe_mode !== 'off');
  const httpsMonitors = core.websites.filter(monitor => monitor.enabled && isHttpsMonitor(monitor));
  const sslSetting = String(settings.ssl_probe_client || 'auto').trim();
  let websiteTasks: StoredWebsiteMonitor[] = [];
  let sslTasks: StoredWebsiteMonitor[] = [];
  const needsRegions = hasProbeMonitors && core.websites.some(monitor => monitor.enabled && monitor.agent_probe_mode === 'country_auto');
  const needsSslChoice = httpsMonitors.length > 0 && sslSetting === 'auto';
  const entries = !core.snapshot && (needsRegions || needsSslChoice) ? await readLiveEntries(app, null, 60_000) : new Map<string, LiveEntry>();
  if (hasProbeMonitors) {
    const regions = new Map<string, string>();
    for (const client of core.clients) {
      const region = entries.get(client.uuid)?.m?.region || client.seed?.region;
      if (region) regions.set(client.uuid, region);
    }
    websiteTasks = websiteProbeTasksForClient(core, client.uuid, regions);
  }
  if (httpsMonitors.length > 0 && sslProbeClientUuid(core, entries, now) === client.uuid) {
    const assigned = new Set(websiteTasks.map(monitor => monitor.id));
    sslTasks = httpsMonitors.filter(monitor => !assigned.has(monitor.id)).slice(0, 50);
  }
  const sampleIntervalSec = active ? activeIntervalSec : Math.min(idleIntervalSec, 60);
  const reportIntervalSec = active ? activeIntervalSec : idleIntervalSec;
  const edgeOne = app.env.EDGEONE === true || app.env.EDGEONE === 'true';
  const trafficResetDay = Number(client.traffic_reset_day);
  return {
    type: 'policy',
    mode: active ? 'active' : 'idle',
    sample_interval_sec: sampleIntervalSec,
    report_interval_sec: reportIntervalSec,
    ping_interval_sec: pingIntervalSec,
    ping_policy_version: await pingPolicyVersion(pingTasks, pingIntervalSec),
    ping_tasks: pingTasks.map(task => ({
      id: task.id,
      name: task.name,
      type: task.type,
      target: task.target,
      interval_sec: task.interval_sec,
      clients: task.clients,
      all_clients: task.all_clients,
    })),
    website_probe_tasks: websiteTasks.map(monitor => ({
      id: monitor.id,
      config_revision: monitor.config_revision,
      name: monitor.name,
      url: monitor.url,
      method: monitor.method,
      expected_status_min: monitor.expected_status_min,
      expected_status_max: monitor.expected_status_max,
      timeout_sec: monitor.timeout_sec,
      interval_sec: monitor.interval_sec,
    })).concat(sslTasks.map(monitor => ({
      id: monitor.id,
      config_revision: monitor.config_revision,
      name: monitor.name,
      url: monitor.url,
      method: 'HEAD' as const,
      expected_status_min: monitor.expected_status_min,
      expected_status_max: monitor.expected_status_max,
      timeout_sec: monitor.timeout_sec,
      interval_sec: Math.max(SSL_PROBE_INTERVAL_SEC, monitor.interval_sec),
    }))),
    // EO HTTP Agent 在采样、上传间隔相等时本轮就会发送，额外强制上报会发两次。
    report_now: active && (!edgeOne || reportIntervalSec > sampleIntervalSec),
    viewer_count: active ? 1 : 0,
    viewer_ttl_sec: viewerTtlSec,
    policy_ttl_sec: 30,
    idle_policy_ttl_sec: Math.min(idleIntervalSec, 180),
    ...(Number.isInteger(trafficResetDay) && trafficResetDay >= 1 && trafficResetDay <= 31 ? { traffic_reset_day: trafficResetDay } : {}),
    timestamp: now,
  };
}

// ---------------------------------------------------------------------------
// 上报
// ---------------------------------------------------------------------------

function nonEmptyString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function isUnknownRegion(value: string): boolean {
  return /^(unknown|未知)$/i.test(value.trim());
}

function preferredRegion(...values: unknown[]): string {
  const candidates = values.map(value => nonEmptyString(value)).filter(value => value && !isUnknownRegion(value));
  return candidates.find(value => !/^[A-Z]{2}$/i.test(value)) || candidates[0] || '';
}

function publicIp(...values: unknown[]): string {
  for (const value of values) {
    const ip = nonEmptyString(value);
    if (ip && isPublicIpAddress(ip)) return ip;
  }
  return '';
}

function positiveNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function reportTimestamp(report: Record<string, unknown>, fallback: number, now: number): number {
  const parsed = Number(report.timestamp);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > now + 60_000) return fallback;
  return parsed;
}

function liveTtlMs(report: Record<string, unknown>, settings: Record<string, string>, edgeOne: boolean): number {
  const intervalSec = Number(report.report_interval ?? report.interval_sec ?? report.interval);
  const legacyTtl = !Number.isFinite(intervalSec) || intervalSec <= 0
    ? HTTP_LIVE_TTL_FALLBACK_MS
    : Math.min(Math.max(intervalSec * 3 * 1000, 30_000), HTTP_LIVE_TTL_MAX_MS);
  if (!edgeOne) return legacyTtl;

  // report_interval measures sampling, while idle uploads can batch many
  // samples. Include the server upload schedule, cross-edge cache delay and
  // scheduling overhead even when the last sample was sent in active mode.
  const idleIntervalSec = boundedInt(settings.live_poll_idle_interval_sec, 180, 60, 3600);
  const minimumTtl = Math.max(HTTP_LIVE_TTL_FALLBACK_MS,
    idleIntervalSec * 1000 + EDGEONE_KV_CACHE_MAX_MS + EDGEONE_REPORT_SCHEDULING_MARGIN_MS);
  return Math.min(Math.max(legacyTtl, minimumTtl), HTTP_LIVE_TTL_MAX_MS);
}

function sanitizeReport(report: MonitorReportPayload, sourceIp: string): MonitorReportPayload {
  const safe = { ...report } as MonitorReportPayload & Record<string, unknown>;
  delete safe.token;
  delete safe.authorization;
  delete safe.password;
  for (const field of ['ipv4', 'ipv6'] as const) {
    const value = safe[field];
    if (typeof value === 'string' && value.trim() && !isPublicIpAddress(value.trim())) delete safe[field];
  }
  if (isPublicIpAddress(sourceIp)) {
    const field = sourceIp.includes(':') ? 'ipv6' : 'ipv4';
    if (typeof safe[field] !== 'string' || !isPublicIpAddress(String(safe[field]))) safe[field] = sourceIp;
  }
  if (typeof safe.region === 'string' && (!safe.region.trim() || isUnknownRegion(safe.region))) delete safe.region;
  return safe;
}

/** 由上报合成新的 Agent 信息；返回合并后的 meta 以及 IP 变化说明。 */
function mergeAgentMeta(previous: AgentMeta, reports: MonitorReportPayload[], sourceIp: string, now: number): { meta: AgentMeta; ipChanges: string[] } {
  const latest = reports[reports.length - 1];
  let basic: Record<string, unknown> | null = null;
  for (let index = reports.length - 1; index >= 0; index -= 1) {
    const candidate = reports[index].basic_info;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      basic = candidate as Record<string, unknown>;
      break;
    }
  }
  const sourceV4 = sourceIp && !sourceIp.includes(':') ? sourceIp : '';
  const sourceV6 = sourceIp && sourceIp.includes(':') ? sourceIp : '';
  const ipv4 = publicIp(latest.ipv4, basic?.ipv4, sourceV4, previous.ipv4) || previous.ipv4 || '';
  const ipv6 = publicIp(latest.ipv6, basic?.ipv6, sourceV6, previous.ipv6) || previous.ipv6 || '';
  const meta: AgentMeta = {
    ...previous,
    ipv4,
    ipv6,
    region: preferredRegion(latest.region, basic?.region, previous.region) || previous.region || '',
    version: nonEmptyString(latest.version, previous.version || ''),
  };
  if (Array.isArray(latest.agent_features)) {
    meta.features = latest.agent_features.filter((item): item is string => typeof item === 'string').slice(0, 16).map(item => item.slice(0, 32));
  }
  if (basic) {
    meta.cpu_name = nonEmptyString(basic.cpu_name, previous.cpu_name || '');
    meta.virtualization = nonEmptyString(basic.virtualization, previous.virtualization || '');
    meta.arch = nonEmptyString(basic.arch, previous.arch || '');
    meta.cpu_cores = positiveNumber(basic.cpu_cores, previous.cpu_cores || 0);
    meta.os = nonEmptyString(basic.os, previous.os || '');
    meta.kernel_version = nonEmptyString(basic.kernel_version, previous.kernel_version || '');
    meta.gpu_name = nonEmptyString(basic.gpu_name, previous.gpu_name || '');
    meta.mem_total = positiveNumber(basic.mem_total, previous.mem_total || 0);
    meta.swap_total = nonNegativeNumber(basic.swap_total, previous.swap_total || 0);
    meta.disk_total = basic.disk_total === undefined ? (previous.disk_total || 0) : positiveNumber(basic.disk_total);
    meta.version = nonEmptyString(basic.version, meta.version || '');
  } else {
    if (!meta.mem_total && latest.ram_total) meta.mem_total = latest.ram_total;
    if (!meta.swap_total && latest.swap_total) meta.swap_total = latest.swap_total;
    if (!meta.disk_total && latest.disk_total) meta.disk_total = latest.disk_total;
  }
  const lastUsedMs = previous.token_last_used_at ? Date.parse(previous.token_last_used_at) : 0;
  if (!lastUsedMs || now - lastUsedMs >= TOKEN_USAGE_REFRESH_MS || (sourceIp && previous.token_last_used_ip !== sourceIp)) {
    meta.token_last_used_at = new Date(now).toISOString();
    meta.token_last_used_ip = sourceIp.slice(0, 128);
  }
  const ipChanges: string[] = [];
  if (previous.ipv4 && ipv4 && previous.ipv4 !== ipv4) ipChanges.push(`IPv4: ${previous.ipv4} → ${ipv4}`);
  if (previous.ipv6 && ipv6 && previous.ipv6 !== ipv6) ipChanges.push(`IPv6: ${previous.ipv6.slice(0, 10)}… → ${ipv6.slice(0, 10)}…`);
  return { meta, ipChanges };
}

export interface IngestResult {
  accepted: number;
  persisted: boolean;
  website_results: number;
  deferred_history: boolean;
}

interface ParsedPing {
  timeMs: number;
  taskId: number;
  value: number;
}

function collectPingResults(reports: Array<{ report: MonitorReportPayload; timeMs: number }>, allowed: Set<number>): ParsedPing[] {
  const results: ParsedPing[] = [];
  for (const { report, timeMs } of reports) {
    const raw = Array.isArray(report.ping_results)
      ? report.ping_results
      : (report.ping && typeof report.ping === 'object' && Array.isArray((report.ping as { results?: unknown }).results))
        ? (report.ping as { results: unknown[] }).results
        : [];
    for (const item of (raw as unknown[]).slice(0, 50)) {
      if (!item || typeof item !== 'object') continue;
      const taskId = Number((item as Record<string, unknown>).task_id);
      const value = Number((item as Record<string, unknown>).value);
      if (!Number.isInteger(taskId) || !allowed.has(taskId)) continue;
      if (!Number.isFinite(value) || (value !== PING_LOSS_VALUE && (value < 0 || value > MAX_PING_VALUE_MS))) continue;
      results.push({ timeMs, taskId, value });
    }
  }
  return results;
}

function collectWebsiteResults(
  reports: Array<{ report: MonitorReportPayload; timeMs: number }>,
  core: AgentConfig,
  uuid: string,
): Array<{ monitor: StoredWebsiteMonitor; check: WebsiteCheckInput }> {
  const monitors = new Map(core.websites.map(monitor => [monitor.id, monitor]));
  const results: Array<{ monitor: StoredWebsiteMonitor; check: WebsiteCheckInput }> = [];
  for (const { report, timeMs } of reports) {
    const raw = Array.isArray(report.website_probe_results) ? report.website_probe_results.slice(0, 50) : [];
    for (const item of raw as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      const monitor = monitors.get(Number(item.monitor_id));
      const configRevision = item.config_revision;
      const latencyMs = Math.round(Number(item.latency_ms));
      const statusCode = item.status_code === null || item.status_code === undefined ? null : Number(item.status_code);
      const rawStatusCode = item.raw_status_code === null || item.raw_status_code === undefined ? statusCode : Number(item.raw_status_code);
      const effectiveStatus = item.effective_status === 'up' ? 'up' : item.effective_status === 'down' ? 'down' : null;
      if (
        !monitor || !monitor.enabled || monitor.agent_probe_mode === 'off' ||
        (monitor.agent_probe_mode === 'selected' && !monitor.agent_probe_clients.includes(uuid)) ||
        typeof configRevision !== 'string' || !UUID_PATTERN.test(configRevision) ||
        !Number.isFinite(latencyMs) || latencyMs < 0 || latencyMs > 60_000 || !effectiveStatus ||
        (statusCode !== null && (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599)) ||
        (rawStatusCode !== null && (!Number.isInteger(rawStatusCode) || rawStatusCode < 100 || rawStatusCode > 599))
      ) continue;
      results.push({
        monitor,
        check: {
          monitor_id: monitor.id,
          config_revision: configRevision,
          checked_at: new Date(timeMs).toISOString(),
          ok: Boolean(item.ok) && effectiveStatus === 'up',
          effective_status: effectiveStatus,
          effective_reason: typeof item.effective_reason === 'string' ? item.effective_reason.slice(0, 80) : effectiveStatus,
          status_code: statusCode,
          raw_status_code: rawStatusCode,
          latency_ms: latencyMs,
          error: typeof item.error === 'string' && item.error ? item.error.slice(0, 120) : null,
          source_type: 'agent',
          source_client: uuid,
        },
      });
    }
  }
  return results;
}

const CERT_ERROR_REASONS = new Set(['cert_expired', 'cert_invalid', 'cert_hostname_mismatch', 'cert_untrusted', 'tls_error']);

/**
 * 从 Agent 的网站探测结果里取出证书信息。只要是本系统的 HTTPS 监控就接受，
 * 不要求该节点被分配为可用性探测节点（证书检查节点只负责证书）。
 */
function collectSslObservations(
  reports: Array<{ report: MonitorReportPayload; timeMs: number }>,
  core: AgentConfig,
): Array<{ monitor: WebsiteIdentity; ssl: SslObservation }> {
  const monitors = new Map(core.websites.map(monitor => [monitor.id, monitor]));
  const latest = new Map<number, { monitor: WebsiteIdentity; ssl: SslObservation }>();
  for (const { report, timeMs } of reports) {
    const raw = Array.isArray(report.website_probe_results) ? report.website_probe_results.slice(0, 50) : [];
    for (const item of raw as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      const id = Number(item.monitor_id);
      const full = monitors.get(id);
      const revision = core.snapshot?.ssl_revisions?.[String(id)];
      const monitor = full && isHttpsMonitor(full) ? full
        : revision ? { id, enabled: true, config_revision: revision } : null;
      if (!monitor?.enabled || item.config_revision !== monitor.config_revision) continue;
      const expiresMs = typeof item.cert_expires_at === 'string' ? Date.parse(item.cert_expires_at) : Number.NaN;
      const reason = typeof item.effective_reason === 'string' ? item.effective_reason : '';
      const certError = CERT_ERROR_REASONS.has(reason) ? reason : null;
      if (!Number.isFinite(expiresMs) && !certError) continue;
      latest.set(monitor.id, {
        monitor,
        ssl: {
          expires_at: Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null,
          issuer: typeof item.cert_issuer === 'string' && item.cert_issuer ? item.cert_issuer.slice(0, 120) : null,
          error: certError,
          checked_at: new Date(timeMs).toISOString(),
        },
      });
    }
  }
  return [...latest.values()];
}

/**
 * 旧版 Agent（HTTP 模式）把系统、CPU、地区等基础信息单独 POST 到 /api/clients/uploadBasicInfo。
 * 只合并进实时条目的 meta，不改变在线状态。
 */
export async function ingestBasicInfo(app: AppServices, client: AgentClient, body: Record<string, unknown>, sourceIp: string): Promise<void> {
  const now = app.now();
  const basic = { ...body };
  delete basic.token;
  await writeLiveEntry(app, client.uuid, (previous) => {
    const merged = mergeAgentMeta(previous?.m || {}, [{ basic_info: basic, version: basic.version } as unknown as MonitorReportPayload], sourceIp, now);
    return previous
      ? { ...previous, m: merged.meta }
      : { t: 0, exp: 0, r: {}, m: merged.meta };
  });
}

export function extractReportItems(body: Record<string, unknown>): Record<string, unknown>[] {
  const raw = Array.isArray(body.reports) ? body.reports.slice(0, MAX_REPORTS_PER_BATCH) : [body];
  return raw.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

export async function ingestReports(
  app: AppServices,
  core: AgentConfig,
  client: AgentClient,
  rawReports: Record<string, unknown>[],
  sourceIp: string,
  inlinePolicy: boolean,
): Promise<IngestResult> {
  const now = app.now();
  const settings = adminSettingsOf(core);
  const uuid = client.uuid;
  const items = rawReports
    .map((raw) => {
      const normalized = normalizeMonitorReport(raw);
      return { report: sanitizeReport(normalized, sourceIp), timeMs: reportTimestamp(normalized, now, now) };
    })
    .sort((a, b) => a.timeMs - b.timeMs);
  const latest = items[items.length - 1].report;

  // 1. 实时状态（必做）。
  let ipChanges: string[] = [];
  let previousHistoryAt = 0;
  const recordIntervalSec = boundedInt(settings.record_persist_interval_sec, 120, 30, 3600);
  const pingIntervalSec = boundedInt(settings.ping_record_persist_interval_sec, 120, 60, 3600);
  const allowedPingTasks = new Set(pingTasksForClient(core, uuid, pingIntervalSec).map(task => Number(task.id)));
  const pings = collectPingResults(items, allowedPingTasks);
  const recordEnabled = settings.record_enabled !== 'false';
  const historyDueAt = (entry: Pick<LiveEntry, 'h'> | undefined) => (entry?.h || 0) + recordIntervalSec * 950;
  let writeHistory = false;
  const heartbeat = (previous: Pick<LiveEntry, 'm' | 'h'> | undefined): LiveEntry => {
    const merged = mergeAgentMeta(previous?.m || {}, items.map(item => item.report), sourceIp, now);
    ipChanges = merged.ipChanges;
    previousHistoryAt = previous?.h || 0;
    writeHistory = recordEnabled && (now >= historyDueAt(previous) || pings.length > 0 || items.length > 1);
    return {
      t: now,
      exp: now + liveTtlMs(latest, settings, app.env.EDGEONE === true || app.env.EDGEONE === 'true'),
      r: compactLiveReport(latest),
      m: merged.meta,
      h: writeHistory ? now : previousHistoryAt,
      ...(app.env.MONITOR_BACKEND === 'supabase' ? { inline_policy: inlinePolicy } : {}),
    };
  };
  if (core.snapshot?.heartbeat) {
    // The authentication RPC already read this node's metadata and history cursor.
    await app.kv.put(nodeLiveKey(uuid), JSON.stringify(heartbeat(core.snapshot.heartbeat)));
  } else {
    await writeLiveEntry(app, uuid, heartbeat);
  }

  // 2. Agent 网站探测结果（有才写）。
  const websiteResults = recordEnabled ? collectWebsiteResults(items, core, uuid) : [];
  const sslResults = collectSslObservations(items, core);
  let websiteApplied = 0;
  if ((websiteResults.length > 0 || sslResults.length > 0) && app.kv.canSpend(2)) {
    await mutateWebsites(app, (doc) => {
      let changed = false;
      for (const { monitor, check } of websiteResults) {
        if (applyWebsiteCheck(doc, monitor, check, now)) {
          websiteApplied += 1;
          changed = true;
        }
      }
      for (const { monitor, ssl } of sslResults) {
        if (applySslObservation(doc, monitor, ssl)) changed = true;
      }
      return changed;
    }, { writeIf: (changed) => changed });
  }

  // 3. 历史、Ping、GPU、负载告警（到期才写）。
  let persisted = false;
  let deferredHistory = false;
  if (writeHistory) {
    if (app.env.MONITOR_BACKEND === 'supabase' || app.kv.canSpend(2)) {
      const retentionHours = boundedInt(settings.record_preserve_time, 72, 1, 72);
      const pingRetentionHours = boundedInt(settings.ping_record_preserve_time, retentionHours, 1, 72);
      const pingTaskIds = core.snapshot?.ping_ids ?? core.ping_tasks.map(task => Number(task.id));
      const rules = core.load_notifications.filter(rule => rule.clients.length === 0 || rule.clients.includes(uuid));
      const records: Array<{ timeMs: number; record: MonitorRecord }> = items.map(item => ({
        timeMs: item.timeMs,
        record: toMonitorRecord(uuid, new Date(item.timeMs).toISOString(), item.report),
      }));
      const lastWithGpu = [...items].reverse().find(item => Array.isArray(item.report.gpus) && item.report.gpus.length > 0);
      persisted = await mutateNodeDoc(app, uuid, {
        nowMs: now, retentionHours, pingRetentionHours, pingTaskIds, rules,
      }, async (doc, previous) => {
        const changed = appendRecords(doc, records, { nowMs: now, intervalSec: recordIntervalSec, retentionHours });
        if (pings.length > 0) {
          appendPingResults(doc, pings, {
            nowMs: now, intervalSec: pingIntervalSec, retentionHours: pingRetentionHours,
            validTaskIds: new Set(pingTaskIds.map(String)),
          });
        }
        if (lastWithGpu) appendGpuSnapshot(doc, lastWithGpu.timeMs, lastWithGpu.report.gpus, retentionHours);
        await evaluateLoadAlerts(app, core, client, settings, doc.load_alerts, now, (id, startMs, endMs, metric, threshold) =>
          loadMetricWindowStats(doc, startMs, endMs, metric, threshold, previous[id]));
        return changed;
      });
    } else {
      deferredHistory = true;
    }
  }

  // 4. IP 变化通知（可选）。
  if (ipChanges.length > 0) {
    queueAudit(app, 'system', 'ip_change', `IP 变更: ${client.name} ${ipChanges.join(', ')}`);
    if (settings.enable_ip_change_notification === 'true' && app.subrequests.canSpend(notificationCost(settings))) {
      try {
        await sendNotification(app, await channelSettings(app, core, settings), buildIpChangeNotification({ nodeName: client.name, parts: ipChanges }));
      } catch (error) {
        if (!(error instanceof SubrequestBudgetExceeded)) throw error;
      }
    }
  }

  return { accepted: items.length, persisted, website_results: websiteApplied, deferred_history: deferredHistory };
}

async function channelSettings(app: AppServices, core: AgentConfig, settings: Record<string, string>) {
  return core.snapshot && settings.notification_method !== 'none'
    ? adminSettingsOf(await readCore(app, 0)) : settings;
}

async function evaluateLoadAlerts(
  app: AppServices,
  core: AgentConfig,
  client: AgentClient,
  settings: Record<string, string>,
  state: Record<string, number>,
  now: number,
  stats: (id: number, startMs: number, endMs: number, metric: 'cpu' | 'ram' | 'load' | 'disk' | 'temp', threshold: number) => { samples: number; exceeded: number; avg_value: number },
): Promise<void> {
  const rules = core.load_notifications.filter(rule => rule.clients.length === 0 || rule.clients.includes(client.uuid));
  const validIds = new Set((core.snapshot?.rule_ids ?? core.load_notifications.map(rule => rule.id)).map(String));
  for (const key of Object.keys(state)) if (!validIds.has(key)) delete state[key];
  for (const rule of rules) {
    const intervalMs = Math.max(1, Number(rule.interval_min || 15)) * 60_000;
    const last = state[String(rule.id)] || 0;
    if (last && now - last < intervalMs) continue;
    const threshold = Number(rule.threshold ?? 80);
    const ratio = Math.max(0, Math.min(1, Number(rule.ratio ?? 0.8)));
    const result = stats(rule.id, now - intervalMs, now, rule.metric, threshold);
    if (result.samples < 2) continue;
    const exceedRatio = result.exceeded / result.samples;
    if (exceedRatio < ratio) continue;
    if (settings.notification_method !== 'none' && !app.subrequests.canSpend(notificationCost(settings))) return;
    const label = METRIC_LABELS[rule.metric] || rule.metric;
    let sent = false;
    try {
      sent = await sendNotification(app, await channelSettings(app, core, settings), buildLoadNotification({
        ruleName: rule.name,
        nodeName: client.name || client.uuid,
        metricLabel: label,
        avgValue: result.avg_value,
        threshold,
        exceedRatio,
        requiredRatio: ratio,
        eventTime: new Date(now),
      }));
    } catch (error) {
      if (error instanceof SubrequestBudgetExceeded) return;
      throw error;
    }
    if (sent || settings.notification_method === 'none') {
      state[String(rule.id)] = now;
      queueAudit(app, 'system', 'load_notify', `${sent ? '已发送' : '已记录'}负载告警: ${client.name || client.uuid} - ${label}`);
    }
  }
}
