import { Badge, Flex, Link, Text } from '@radix-ui/themes';
import { Clock, Cloud, Database } from 'lucide-react';
import type { PolicyClients, ResourceEstimate, SupabaseUsage } from '../../../../worker/src/utils/capacity-estimate';

const labels: Record<ResourceEstimate['key'], string> = {
  function_requests: 'Edge Functions 调用',
  kv_reads: 'Pages KV 读取',
  kv_writes: 'Pages KV 写入',
  kv_storage_bytes: 'Pages KV 存储',
  monitor_reports: 'Agent 上报',
  policy_requests: '单独拉取策略',
  viewer_polls: '面板轮询',
  history_points: '节点历史明细',
  ping_points: 'Ping 历史明细',
};

function count(value: number, max?: number): string {
  const first = value.toLocaleString();
  return max != null && max > value ? first + ' – ' + max.toLocaleString() : first;
}

function size(bytes: number): string {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + ' GB';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  if (bytes >= 1e3) return (bytes / 1e3).toFixed(1) + ' KB';
  return bytes + ' B';
}

function time(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

// Public free-tier references only. Neither provider's billing API is queried.
const FREE_CALLS = 1_000_000;
const FREE_DATABASE = 500_000_000;

function ReferenceBar({ min, max = min, reference, label }: {
  min: number; max?: number; reference: number; label: string;
}) {
  const percent = (value: number) => value * 100 / reference;
  const color = max >= reference ? 'red' : max >= reference * 0.8 ? 'amber' : 'green';
  const range = max > min;
  const ratio = (value: number) => percent(value).toFixed(1) + '%';
  return <div className={`quota-estimate-card-${color}`}>
    <div className="quota-estimate-track" aria-hidden="true">
      {range && <div className="quota-estimate-fill capacity-possible" style={{ width: Math.min(100, percent(max)) + '%' }} />}
      <div className="quota-estimate-fill" style={{ width: Math.min(100, percent(min)) + '%' }} />
    </div>
    <Flex align="center" justify="between" wrap="wrap" gap="1" mt="1">
      <Text size="1" color="gray">免费版参考 {label}</Text>
      <Text size="1" color={color} weight="medium">{range ? ratio(min) + ' – ' + ratio(max) : ratio(min)}</Text>
    </Flex>
  </div>;
}

export function SupabaseUsageSummary({ usage, modes, requests, retentionHours, recording }: {
  usage?: SupabaseUsage;
  modes: PolicyClients;
  requests: ResourceEstimate;
  retentionHours: number;
  recording: boolean;
}) {
  const measured = usage?.status === 'ok' ? usage : null;
  const calls = requests.typical * 30;
  const maxCalls = (requests.typicalMax ?? requests.typical) * 30;
  return <>
    <div className="quota-estimate-bar-grid capacity-summary">
      <div className="quota-estimate-card">
        <Flex align="center" gap="2" wrap="wrap">
          <Cloud size={16} /><Text size="2" weight="medium">Cloud Functions</Text>
          <Badge color="blue">30 天预估</Badge>
        </Flex>
        <strong className="capacity-stat">{count(calls, maxCalls)} 次</strong>
        <ReferenceBar min={calls} max={maxCalls} reference={FREE_CALLS} label="100 万次" />
        <Text size="1" color="gray">每天约 {count(requests.typical, requests.typicalMax)} 次</Text>
      </div>
      <div className="quota-estimate-card">
        <Flex align="center" gap="2" wrap="wrap">
          <Database size={16} /><Text size="2" weight="medium">Supabase 数据库</Text>
          {measured && <Badge color="green">实测</Badge>}
        </Flex>
        {measured ? <>
          <strong className="capacity-stat">{size(measured.database_bytes)}</strong>
          <ReferenceBar min={measured.database_bytes} reference={FREE_DATABASE} label="500 MB" />
          <Text size="1" color="gray">历史表 {size(measured.history_bytes)} · 文档表 {size(measured.documents_bytes)}</Text>
        </> : <>
          <Text size="2" color="gray">{usage?.status === 'missing'
            ? '尚未安装容量查询函数。执行 006 容量迁移后可查看数据库大小和清理记录。'
            : '暂时无法读取数据库大小和清理记录，请稍后刷新。'}</Text>
          <Link size="1" href="https://supabase.com/dashboard/" target="_blank" rel="noopener noreferrer">查看 Supabase 控制台 ↗</Link>
        </>}
      </div>
    </div>
    <div className="capacity-cleanup">
      <Flex align="center" gap="2" wrap="wrap">
        <Clock size={14} />
        <Text size="2" weight="medium">历史清理</Text>
        {measured && <Text size="1">{measured.last_cleanup_at
          ? `上次成功 ${time(measured.last_cleanup_at)} · 删除 ${count(measured.last_deleted)} 行`
          : '尚无成功记录'}</Text>}
      </Flex>
      <Text as="p" size="1" color="gray" mt="1">
        {recording ? `明细保留 4 小时，10 分钟聚合数据保留 ${retentionHours} 小时。` : '已关闭历史记录，现有数据仍按原到期时间清理。'}
        距上次成功满 1 小时后，由下一次节点上报触发。
      </Text>
    </div>
    <Flex gap="2" align="center" wrap="wrap" mt="3">
      <Text size="2" weight="medium">节点策略</Text>
      <Badge color="green">随上报接收 {modes.inline}</Badge>
      <Badge color="orange">单独拉取 {modes.separate}</Badge>
      {modes.unknown > 0 && <Badge color="gray">待识别 {modes.unknown}</Badge>}
    </Flex>
    <Text as="p" size="1" color="gray" mt="1">
      按最近一次上报识别。{modes.unknown > 0 && '区间两端分别假设待识别节点全部随上报接收或全部单独拉取。'}
      {modes.separate > 0 && '升级单独拉取策略的 Agent 可减少请求。'}
    </Text>
    <details className="capacity-reference">
      <summary>用量口径{measured ? ` · 数据库采集于 ${time(measured.measured_at)}` : ''}</summary>
      <Text as="p" size="1">
        函数调用按全部节点在线和一名访客估算，不含启动、重试、后台操作和其他访客。
        数据库大小包含其他表与索引，清理后空间可复用，文件未必立即缩小。
        百分比只对比免费版参考值。套餐实际用量、计费周期、执行时长与流量请查看
        <Link href="https://pages.edgeone.ai/document/limits-and-quotas" target="_blank" rel="noopener noreferrer"> EdgeOne 额度说明</Link> 和
        <Link href="https://supabase.com/docs/guides/platform/database-size" target="_blank" rel="noopener noreferrer"> Supabase 用量说明</Link>。
      </Text>
    </details>
  </>;
}

function Usage({ row, peak }: { row: ResourceEstimate; peak: boolean }) {
  const value = peak ? row.peak : row.typical;
  const max = peak ? row.peakMax : row.typicalMax;
  const points = row.key.endsWith('_points');
  if (row.period === 'retained') return <Badge color="blue">{size(value)}</Badge>;
  return <>
    <Badge color={points ? 'purple' : 'blue'} variant="soft">
      {row.estimate === 'lower_bound' ? '≥ ' : ''}{count(value, max)} {points ? '点' : '次'}/天
    </Badge>
    {!points && <Text as="div" size="1" color="gray">{count(value * 30, max == null ? undefined : max * 30)} 次/30 天</Text>}
  </>;
}

export default function CapacityResources({ resources, dailyViewMinutes, supabase = false }: {
  resources: ResourceEstimate[]; dailyViewMinutes: number; supabase?: boolean;
}) {
  return <section className="capacity-resources" aria-label="分项资源用量估算">
    <Text as="p" size="2" weight="bold">分项用量预估</Text>
    <Text as="p" size="1" color="gray">
      {supabase ? '历史点包含在节点上报中，不额外计入函数调用。' : '实际计费以腾讯云控制台为准。≥ 表示下限。'}
    </Text>
    <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
      <table className="capacity-resource-table" aria-label="分项资源用量估算">
        <thead><tr><th>资源</th><th>每天观看 {dailyViewMinutes} 分钟</th><th>全天有人观看</th></tr></thead>
        <tbody>{resources.map(row => <tr key={row.key} data-resource={row.key}>
          <th scope="row">
            {supabase && row.key === 'function_requests' ? '云函数合计' : labels[row.key]}
            <details><summary>说明</summary>{row.notes.map(note => <p key={note}>{note}</p>)}</details>
          </th>
          <td><Usage row={row} peak={false} /></td>
          <td><Usage row={row} peak /></td>
        </tr>)}</tbody>
      </table>
    </div>
  </section>;
}
