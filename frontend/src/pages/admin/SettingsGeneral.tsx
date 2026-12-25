import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Badge, Box, Button, Dialog, Flex, Text } from '@radix-ui/themes';
import { Clock, Database, Gauge, RefreshCw, Save, Server } from 'lucide-react';
import { toast } from 'sonner';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { DEFAULT_LIVE_POLL_CONFIG, LIVE_POLL_SETTINGS_UPDATED_EVENT } from '../../contexts/livePolling';
import { SettingCard, SettingInput, SettingToggle } from '../../components/admin/SettingCard';
import { getChangedSettings, type SettingsMap } from '../../utils/settingsDiff';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';
import type { SettingsLayoutOutletContext } from './SettingsLayout';
import { buildResourceEstimates, type PolicyClients, type SupabaseUsage } from '../../../../worker/src/utils/capacity-estimate';
import CapacityResources, { SupabaseUsageSummary } from '../../components/admin/CapacityResources';

interface CapacityEstimate {
  backend: 'kv' | 'supabase';
  clients: number;
  policy_clients?: PolicyClients;
  supabase_usage?: SupabaseUsage;
  website_edge_checks_per_day?: number;
  website_monitors?: number;
  capacity_daily_view_minutes?: number;
  ping_tasks?: Array<{ id: number; name?: string; target_client_count?: number }>;
}

const DEFAULT_RETENTION_HOURS = 72;
const MAX_RETENTION_HOURS = 72;
const DEFAULT_ACTIVE_SAMPLE_SEC = DEFAULT_LIVE_POLL_CONFIG.activeIntervalMs / 1000;
const DEFAULT_IDLE_UPLOAD_SEC = DEFAULT_LIVE_POLL_CONFIG.idleIntervalMs / 1000;
const MIN_IDLE_UPLOAD_SEC = 60;
const DEFAULT_VIEWER_TTL_SEC = DEFAULT_LIVE_POLL_CONFIG.activeMaxDurationMs / 1000;
const DEFAULT_RECORD_PERSIST_SEC = 120;
const DEFAULT_PING_RECORD_PERSIST_SEC = 120;
const DEFAULT_DAILY_VIEW_MINUTES = 60;
const DEFAULT_OFFLINE_CONFIRM_ROUNDS = 3;

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function formatInteger(value: number | undefined): string {
  return Math.ceil(Number(value || 0)).toLocaleString();
}

function formatBytes(bytes: number | undefined): string {
  const value = Math.max(0, Number(bytes || 0));
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

function getSettingValue(settings: SettingsMap, key: string, fallback: string): string {
  return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
}

function normalizeGeneralSettings(settings: SettingsMap): SettingsMap {
  return { ...settings };
}

function EstimateMetric({
  label,
  value,
  tone,
  density = 'medium',
}: {
  label: string;
  value: string;
  tone?: 'blue' | 'green' | 'amber' | 'orange' | 'red' | 'purple';
  density?: 'short' | 'medium' | 'long';
}) {
  return (
    <Flex direction="column" gap="1" className={`quota-estimate-metric quota-estimate-metric-${density}`} style={{ minWidth: 0 }}>
      <Text size="1" color="gray">{label}</Text>
      <Badge variant="soft" color={tone || 'gray'} style={{ width: 'fit-content' }}>{value}</Badge>
    </Flex>
  );
}

function UsageCard({ label, value, caption, icon }: { label: string; value: string; caption: string; icon: React.ReactNode }) {
  return (
    <div className="quota-estimate-card quota-estimate-card-green">
      <Flex align="center" gap="2" style={{ minWidth: 0 }}>
        <span className="quota-estimate-icon" aria-hidden="true">{icon}</span>
        <Flex direction="column" style={{ minWidth: 0 }}>
          <Text size="1" color="gray">{label}</Text>
          <Text size="3" weight="bold" style={{ fontFamily: 'var(--font-mono, monospace)' }}>{value}</Text>
        </Flex>
      </Flex>
      <Text size="1" color="gray">{caption}</Text>
    </div>
  );
}

export default function SettingsGeneral() {
  const apiFetch = useApi();
  const { setAction, settingsCache, loadSettingsScope, setSettingsScope } = useOutletContext<SettingsLayoutOutletContext>();
  const [settings, setSettings] = useState<SettingsMap>(() => normalizeGeneralSettings(settingsCache.general || {}));
  const [originalSettings, setOriginalSettings] = useState<SettingsMap>(() => settingsCache.general || {});
  const [capacity, setCapacity] = useState<CapacityEstimate | null>(null);
  const [capacityLoading, setCapacityLoading] = useState(true);
  const [loading, setLoading] = useState(!settingsCache.general);
  const [settingsReady, setSettingsReady] = useState(Boolean(settingsCache.general));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [refreshingCounts, setRefreshingCounts] = useState(false);
  const [explainDialog, setExplainDialog] = useState<'cleanup' | 'refresh' | null>(null);
  const [cronUrl, setCronUrl] = useState('');

  const refreshCapacity = useCallback(async () => {
    setCapacityLoading(true);
    try {
      const data = await apiFetch('/admin/capacity');
      if (!Number.isSafeInteger(data?.clients) || data.clients < 0 ||
          (data.backend !== 'kv' && data.backend !== 'supabase')) {
        throw new Error('容量接口缺少后端信息');
      }
      setCapacity(data);
    } catch {
      setCapacity(null);
    } finally {
      setCapacityLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    loadSettingsScope('general')
      .then((settingsData) => {
        if (cancelled) return;
        setSettings(normalizeGeneralSettings(settingsData));
        setOriginalSettings(settingsData);
        setSettingsReady(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : '读取设置失败');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [loadSettingsScope, reloadKey]);

  useEffect(() => { void refreshCapacity(); }, [refreshCapacity]);

  const updateSetting = (key: string, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
  };

  const updateRetentionHours = (value: string) => {
    setSettings((prev) => ({
      ...prev,
      record_preserve_time: value,
      ping_record_preserve_time: value,
    }));
  };

  const derived = useMemo(() => {
    const clients = Math.max(0, Number(capacity?.clients || 0));
    const retentionHours = clampInteger(
      settings.record_preserve_time || settings.ping_record_preserve_time,
      DEFAULT_RETENTION_HOURS,
      1,
      MAX_RETENTION_HOURS,
    );
    const sampleIntervalSec = clampInteger(settings.live_poll_active_interval_sec, DEFAULT_ACTIVE_SAMPLE_SEC, 3, 300);
    const idleUploadIntervalSec = clampInteger(settings.live_poll_idle_interval_sec, DEFAULT_IDLE_UPLOAD_SEC, MIN_IDLE_UPLOAD_SEC, 3600);
    const viewerTtlSec = clampInteger(settings.live_poll_active_max_duration_sec, DEFAULT_VIEWER_TTL_SEC, 60, 3600);
    const recordPersistIntervalSec = clampInteger(settings.record_persist_interval_sec, DEFAULT_RECORD_PERSIST_SEC, 30, 3600);
    const pingRecordPersistIntervalSec = clampInteger(settings.ping_record_persist_interval_sec, DEFAULT_PING_RECORD_PERSIST_SEC, 60, 3600);
    const dailyViewMinutes = clampInteger(
      settings.capacity_daily_view_minutes,
      Number(capacity?.capacity_daily_view_minutes ?? DEFAULT_DAILY_VIEW_MINUTES),
      0,
      1440,
    );
    const pingAssignments = (capacity?.ping_tasks || []).reduce((sum, task) => sum + Math.max(0, Number(task.target_client_count || 0)), 0);
    const estimate = buildResourceEstimates({
      backend: capacity?.backend,
      policyClients: capacity?.policy_clients,
      recordEnabled: settings.record_enabled !== 'false',
      clientCount: clients,
      pingTasksPerClient: clients > 0 ? pingAssignments / clients : 0,
      websiteMonitorCount: Math.max(0, Number(capacity?.website_monitors || 0)),
      websiteEdgeChecksPerDay: capacity?.website_edge_checks_per_day ?? 0,
      activeSecondsPerDay: dailyViewMinutes * 60,
      activeIntervalSec: sampleIntervalSec,
      idleIntervalSec: idleUploadIntervalSec,
      recordIntervalSec: recordPersistIntervalSec,
      pingIntervalSec: pingRecordPersistIntervalSec,
      retentionHours,
    });
    return {
      clients,
      retentionHours,
      sampleIntervalSec,
      idleUploadIntervalSec,
      viewerTtlSec,
      recordPersistIntervalSec,
      pingRecordPersistIntervalSec,
      dailyViewMinutes,
      estimate,
    };
  }, [capacity, settings]);

  const handleSave = useCallback(async () => {
    if (!settingsReady || loading || loadError || saving) return;
    const payload = {
      ...settings,
      record_preserve_time: String(derived.retentionHours),
      ping_record_preserve_time: String(derived.retentionHours),
      live_poll_active_interval_sec: String(derived.sampleIntervalSec),
      live_poll_idle_interval_sec: String(derived.idleUploadIntervalSec),
      live_poll_active_max_duration_sec: String(derived.viewerTtlSec),
      record_persist_interval_sec: String(derived.recordPersistIntervalSec),
      ping_record_persist_interval_sec: String(derived.pingRecordPersistIntervalSec),
      capacity_daily_view_minutes: String(derived.dailyViewMinutes),
    };
    const changedSettings = getChangedSettings(payload, originalSettings);
    if (Object.keys(changedSettings).length === 0) {
      toast.info('没有需要保存的改动');
      return;
    }

    setSaving(true);
    try {
      const result = await apiFetch('/admin/settings', {
        method: 'POST',
        body: JSON.stringify(changedSettings),
      });
      if (result.success) {
        setSettings(payload);
        setOriginalSettings(payload);
        setSettingsScope('general', payload);
        window.dispatchEvent(new CustomEvent(LIVE_POLL_SETTINGS_UPDATED_EVENT, { detail: payload }));
        notifyPublicDataUpdated();
        toast.success('设置已保存');
      } else {
        toast.error(result.error || '保存失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }, [apiFetch, derived, originalSettings, setSettingsScope, settings, settingsReady, loading, loadError, saving]);

  const handleMaintenanceCleanup = useCallback(async () => {
    setCleaning(true);
    try {
      const result = await apiFetch('/admin/maintenance/cleanup', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (result.success) {
        toast.success(`维护清理完成，删除 ${formatInteger(Number(result.deleted?.audit_logs || 0))} 条过期审计日志（节点历史按保留时长自动滚动）`);
        await refreshCapacity();
      } else {
        toast.error(result.error || '维护清理失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '维护清理失败');
    } finally {
      setCleaning(false);
    }
  }, [apiFetch, refreshCapacity]);

  const handleRunMaintenance = useCallback(async () => {
    setRefreshingCounts(true);
    try {
      const result = await apiFetch('/admin/cron/run', { method: 'POST', body: JSON.stringify({}) });
      if (result.ran) {
        const steps = Array.isArray(result.steps) ? result.steps.map((step: { step: string; status: string }) => `${step.step}:${step.status}`).join('，') : '';
        toast.success(`定时维护已执行${steps ? `（${steps}）` : ''}`);
      } else {
        toast.info(result.reason === 'lease_held' ? '维护任务刚刚在其他请求中运行过，请稍后再试' : '维护任务暂未执行');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '执行失败');
    } finally {
      setRefreshingCounts(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    apiFetch('/admin/cron/secret').then((result) => {
      if (result && typeof result.url === 'string') setCronUrl(result.url);
    }).catch(() => {});
  }, [apiFetch]);

  const headerAction = useMemo(() => (
    <Button onClick={handleSave} disabled={!settingsReady || loading || Boolean(loadError) || saving}>
      <Save size={16} /> {saving ? '保存中…' : '保存'}
    </Button>
  ), [handleSave, settingsReady, loading, loadError, saving]);

  useEffect(() => {
    setAction(headerAction);
    return () => setAction(null);
  }, [headerAction, setAction]);

  if (loading) return <Loading />;

  const loadFailure = loadError && <Flex align="center" gap="2">
    <Text color="red" role="alert">读取设置失败：{loadError}</Text>
    <Button variant="soft" onClick={() => setReloadKey(value => value + 1)}>重试</Button>
  </Flex>;
  if (!settingsReady) return loadFailure;

  return (
    <Flex direction="column" gap="4">
      {loadFailure}
      <SettingCard title="采集与记录策略" description="调整采集和历史记录策略，预览函数调用与存储用量" defaultOpen>
        <div className="general-settings-workspace">
          <section className="general-settings-manual-panel" aria-labelledby="general-settings-manual-title">
            <Flex align="center" justify="between" gap="2" wrap="wrap" className="general-settings-section-heading">
              <Flex direction="column" gap="1" style={{ minWidth: 0 }}>
                <Text id="general-settings-manual-title" size="2" weight="bold">手动设置</Text>
                <Text size="1" color="gray">修改后即时更新预估值，保存后 Agent 在下次收到策略时生效。</Text>
              </Flex>
              <Badge variant="soft" color="blue">可编辑</Badge>
            </Flex>

            <div className="general-settings-input-grid">
              <div className="general-setting-span-full general-setting-toggle-row">
                <SettingToggle
                  label="启用数据记录"
                  description="关闭后不再写入历史记录，但不影响实时数据展示"
                  checked={settings.record_enabled !== 'false'}
                  onCheckedChange={(checked) => updateSetting('record_enabled', checked ? 'true' : 'false')}
                />
              </div>
              <SettingInput
                label="历史保留时长（小时）"
                description="10 分钟聚合数据按此时长保留，最长 72 小时。节点和 Ping 明细独立保留 4 小时"
                value={getSettingValue(settings, 'record_preserve_time', getSettingValue(settings, 'ping_record_preserve_time', String(DEFAULT_RETENTION_HOURS)))}
                onChange={updateRetentionHours}
                type="number"
                placeholder="72"
                width="100%"
              />
              <SettingInput
                label="每日预计观看时长（分钟）"
                description="仅用于估算用量，不改变实际采集策略"
                value={getSettingValue(settings, 'capacity_daily_view_minutes', String(DEFAULT_DAILY_VIEW_MINUTES))}
                onChange={(value) => updateSetting('capacity_daily_view_minutes', value)}
                type="number"
                placeholder="60"
                width="100%"
              />
              <SettingInput
                label="有人观看时 · 上报间隔（秒）"
                description="前台有访客活动时，面板轮询与 Agent 上报的间隔。缩短间隔会增加函数请求和数据库写入"
                value={getSettingValue(settings, 'live_poll_active_interval_sec', String(DEFAULT_ACTIVE_SAMPLE_SEC))}
                onChange={(value) => updateSetting('live_poll_active_interval_sec', value)}
                type="number"
                placeholder={String(DEFAULT_ACTIVE_SAMPLE_SEC)}
                width="100%"
              />
              <SettingInput
                label="无人观看时 · 上报间隔（秒）"
                description="至少 60 秒。Agent 每分钟采样，批量上报时接收新策略。打开面板后可能要等到下一次上报才会切换到高频模式"
                value={getSettingValue(settings, 'live_poll_idle_interval_sec', String(DEFAULT_IDLE_UPLOAD_SEC))}
                onChange={(value) => updateSetting('live_poll_idle_interval_sec', value)}
                type="number"
                placeholder={String(DEFAULT_IDLE_UPLOAD_SEC)}
                width="100%"
              />
              <SettingInput
                label="观看状态保持时长（秒）"
                description="访客停止操作后，面板保持高频轮询的时长。若短于空闲上报间隔，部分节点可能错过短暂访问"
                value={getSettingValue(settings, 'live_poll_active_max_duration_sec', String(DEFAULT_VIEWER_TTL_SEC))}
                onChange={(value) => updateSetting('live_poll_active_max_duration_sec', value)}
                type="number"
                placeholder={String(DEFAULT_VIEWER_TTL_SEC)}
                width="100%"
              />
              <SettingInput
                label="历史记录间隔（秒）"
                description="每个节点记录历史点的间隔，最少 30 秒"
                value={getSettingValue(settings, 'record_persist_interval_sec', String(DEFAULT_RECORD_PERSIST_SEC))}
                onChange={(value) => updateSetting('record_persist_interval_sec', value)}
                type="number"
                placeholder="120"
                width="100%"
              />
              <SettingInput
                label="Ping 探测与记录间隔（秒）"
                description="Agent 执行延迟探测的间隔，也是 Ping 历史的记录间隔；最低 60 秒"
                value={getSettingValue(settings, 'ping_record_persist_interval_sec', String(DEFAULT_PING_RECORD_PERSIST_SEC))}
                onChange={(value) => updateSetting('ping_record_persist_interval_sec', value)}
                type="number"
                placeholder="120"
                width="100%"
              />
              <SettingInput
                label="离线确认轮数（轮）"
                description="连续多少轮维护判定为离线才发出告警，任意一轮在线立即清零。有请求时维护约每分钟运行一次"
                value={getSettingValue(settings, 'offline_confirm_rounds', String(DEFAULT_OFFLINE_CONFIRM_ROUNDS))}
                onChange={(value) => updateSetting('offline_confirm_rounds', value)}
                type="number"
                placeholder="3"
                width="100%"
              />
            </div>
          </section>

          <section className="general-settings-calculated-panel" aria-labelledby="general-settings-calculated-title">
            <Box className="quota-estimate-panel quota-estimate-panel-embedded">
              <Flex align="center" justify="between" gap="2" wrap="wrap" mb="3">
                <Flex align="center" gap="2" wrap="wrap">
                  <Gauge size={16} />
                  <Text id="general-settings-calculated-title" size="2" weight="bold">资源用量</Text>
                  {capacity && <Badge color="gray">{capacity.clients} 个节点</Badge>}
                </Flex>
                <Button size="1" variant="soft" onClick={() => void refreshCapacity()} disabled={capacityLoading}>
                  <RefreshCw size={13} /> {capacityLoading ? '读取中…' : '刷新用量'}
                </Button>
              </Flex>
              {!capacity ? (
                <Text as="p" role="status" size="2" color={capacityLoading ? 'gray' : 'orange'}>
                  {capacityLoading ? '正在读取部署信息…' : '无法读取用量，请刷新重试。仍可编辑采集策略。'}
                </Text>
              ) : <>
                {capacity.backend === 'supabase' ? (
                  <SupabaseUsageSummary
                    usage={capacity.supabase_usage}
                    modes={capacity.policy_clients ?? { inline: 0, separate: 0, unknown: derived.clients }}
                    requests={derived.estimate.resource_estimates[0]}
                    retentionHours={derived.retentionHours}
                    recording={settings.record_enabled !== 'false'}
                  />
                ) : 'estimated_kv_writes_per_day' in derived.estimate && <>
                  <Text as="p" size="1" color="gray" mb="3">
                    Edge Functions 与 Pages KV 用量按全部节点随上报接收策略估算。旧版额外请求按全部节点单独拉取策略计算。
                  </Text>
                  <div className="quota-estimate-bar-grid">
                    <UsageCard
                      label="函数请求/天（典型）"
                      value={formatInteger(derived.estimate.estimated_function_requests_per_day)}
                      caption={`全天有人观看约 ${formatInteger(derived.estimate.estimated_function_requests_peak_per_day)} 次/天`}
                      icon={<Server size={15} />}
                    />
                    <UsageCard
                      label="KV 写入/天（典型）"
                      value={formatInteger(derived.estimate.estimated_kv_writes_per_day)}
                      caption={`其中历史写入约 ${formatInteger(derived.estimate.estimated_history_writes_per_day)} 次`}
                      icon={<Database size={15} />}
                    />
                    <UsageCard
                      label="KV 存储（估算）"
                      value={formatBytes(derived.estimate.estimated_storage_bytes)}
                      caption={`保留 ${derived.retentionHours} 小时历史`}
                      icon={<Database size={15} />}
                    />
                  </div>
                  <div className="quota-estimate-metric-grid">
                    <div className="quota-estimate-metric-column quota-estimate-metric-column-short">
                      <EstimateMetric label="节点数" value={formatInteger(derived.clients)} density="short" />
                      <EstimateMetric label="保留时间" value={`${derived.retentionHours} 小时`} density="short" />
                      <EstimateMetric label="Ping 间隔" value={`${derived.pingRecordPersistIntervalSec} 秒`} density="short" />
                    </div>
                    <div className="quota-estimate-metric-column quota-estimate-metric-column-medium">
                      <EstimateMetric label="每日观看时间" value={`${derived.dailyViewMinutes} 分钟`} tone="blue" />
                      <EstimateMetric label="Agent 上报/天" value={formatInteger(derived.estimate.monitor_reports_per_day)} tone="green" />
                      <EstimateMetric label="旧版额外请求/天" value={formatInteger(derived.estimate.legacy_agent_policy_requests_per_day)} tone="green" />
                    </div>
                    <div className="quota-estimate-metric-column quota-estimate-metric-column-long">
                      <EstimateMetric label="KV 读取/天" value={formatInteger(derived.estimate.estimated_kv_reads_per_day)} tone="blue" density="long" />
                      <EstimateMetric label="历史记录间隔" value={`${derived.recordPersistIntervalSec} 秒`} density="long" />
                      <EstimateMetric label="无人时上报间隔" value={`${derived.idleUploadIntervalSec} 秒`} density="long" />
                    </div>
                  </div>
                </>}
                <CapacityResources
                  resources={derived.estimate.resource_estimates}
                  dailyViewMinutes={derived.dailyViewMinutes}
                  supabase={capacity.backend === 'supabase'}
                />
              </>}
              <Flex align="center" justify="between" gap="2" wrap="wrap" mt="3">
                <Text size="2" weight="bold">维护工具</Text>
                <Flex align="center" gap="2" wrap="wrap">
                  <Button size="1" variant="soft" onClick={() => setExplainDialog('cleanup')} disabled={cleaning}>
                    <Database size={13} /> {cleaning ? '清理中…' : '清理审计日志'}
                  </Button>
                  <Button size="1" variant="soft" onClick={() => setExplainDialog('refresh')} disabled={refreshingCounts}>
                    <RefreshCw size={13} /> {refreshingCounts ? '执行中…' : '立即执行维护'}
                  </Button>
                </Flex>
              </Flex>
              <details className="capacity-reference">
                <summary><Clock size={12} /> 外部定时触发（可选）</summary>
                <Text as="p" size="1" color="gray">
                  节点上报、拉取策略和访客访问可触发告警检查与网站检测。所有节点离线且无人访问时，可通过外部定时服务每 1~5 分钟请求下方地址。地址含密钥，请勿分享。
                </Text>
                <Text size="1" style={{ fontFamily: 'var(--font-mono, monospace)', wordBreak: 'break-all' }}>{cronUrl || '（需要配置 JWT_SECRET 或 CRON_SECRET）'}</Text>
              </details>
            </Box>
          </section>
        </div>
      </SettingCard>
      <Dialog.Root open={explainDialog !== null} onOpenChange={(open) => !open && setExplainDialog(null)}>
        <Dialog.Content style={{ maxWidth: 420 }}>
          <Dialog.Title>{explainDialog === 'cleanup' ? '清理审计日志' : '立即执行维护说明'}</Dialog.Title>
          <Dialog.Description size="2" mb="3">
            {explainDialog === 'cleanup'
              ? '仅删除超过保留时长的审计日志。节点历史由系统自动清理。'
              : '立即运行一轮网站检测、离线与到期告警检查。未完成的项目会在下一轮继续。'}
          </Dialog.Description>
          <Flex justify="end" gap="2">
            <Button variant="soft" color="gray" onClick={() => setExplainDialog(null)}>取消</Button>
            <Button
              color={explainDialog === 'cleanup' ? 'red' : undefined}
              onClick={() => {
                const action = explainDialog;
                setExplainDialog(null);
                if (action === 'cleanup') void handleMaintenanceCleanup();
                if (action === 'refresh') void handleRunMaintenance();
              }}
            >
              {explainDialog === 'cleanup' ? '确认清理' : '立即执行'}
            </Button>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>
    </Flex>
  );
}
