import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { productionModule, productionSelected } from './helpers/production-module.mjs';

const { default: Resources, SupabaseUsageSummary } = productionModule('src/components/admin/CapacityResources.tsx');
const modes = { inline: 14, separate: 15, unknown: 2 };
function preview(settings = {}, capacity = {}) {
  return productionSelected('src/pages/admin/SettingsGeneral.tsx', 'derived', {
    settings: { capacity_daily_view_minutes: '60', ...settings },
    capacity: { backend: 'supabase', clients: 31, policy_clients: modes, ...capacity },
  })();
}

test('mixed Agent modes change the estimate without adding KV costs or counting points as invocations', () => {
  const { estimate, dailyViewMinutes } = preview();
  const rows = estimate.resource_estimates;
  assert.equal(estimate.monitor_reports_per_day, 25420);
  assert.equal(estimate.agent_policy_requests_per_day, 15 * 580);
  assert.equal(estimate.estimated_function_requests_per_day, 34480);
  assert.equal(estimate.estimated_function_requests_max_per_day, 35640);
  assert.equal(rows[0].peak, 276480 + 15 * 2880);
  assert.equal(rows[0].peakMax, 276480 + 17 * 2880);
  assert.equal(rows.find(r => r.key === 'history_points').typical, 22320);
  const html = renderToStaticMarkup(createElement(Resources, { resources: rows, dailyViewMinutes, supabase: true }));
  assert.match(html, /云函数合计/);
  assert.match(html, /单独拉取策略/);
  assert.doesNotMatch(html + JSON.stringify(estimate), /kv_|Pages KV|Edge Functions|estimated_storage_bytes/);
});

test('batch reports, idle sampling, recording off and unknown modes remain distinct', () => {
  const capacity = { clients: 1, policy_clients: undefined, ping_tasks: [{ target_client_count: 1 }] };
  const config = { capacity_daily_view_minutes: '0', live_poll_idle_interval_sec: '121' };
  const { estimate } = preview(config, capacity);
  assert.equal(estimate.monitor_reports_per_day, 480);
  assert.equal(estimate.estimated_function_requests_max_per_day, 960);
  for (const key of ['history_points', 'ping_points']) {
    assert.equal(estimate.resource_estimates.find(r => r.key === key).typical, 720);
  }
  const off = preview({ ...config, record_enabled: 'false' }, capacity).estimate;
  assert.equal(off.monitor_reports_per_day, 480);
  assert.ok(off.resource_estimates.filter(r => r.key.endsWith('_points')).every(r => !r.typical && !r.peak));
  const upgraded = preview({}, { policy_clients: { inline: 31, separate: 0, unknown: 0 } }).estimate;
  assert.equal(upgraded.estimated_function_requests_per_day, 25780);
  assert.equal(upgraded.estimated_function_requests_max_per_day, 25780);
});

test('a database measurement stays separate from plan references and unsaved history changes', () => {
  const requests = preview().estimate.resource_estimates[0];
  const usage = {
    status: 'ok', database_bytes: 65200000, history_bytes: 8500000, documents_bytes: 900000,
    last_cleanup_at: '2026-12-24T00:00:00Z', last_deleted: 27, measured_at: '2026-12-24T00:44:10Z',
  };
  const render = (state, recording = true) => renderToStaticMarkup(createElement(SupabaseUsageSummary, {
    requests, modes, usage: state, retentionHours: 36, recording,
  }));
  const html = render(usage);
  assert.match(html, /65.2 MB/);
  assert.match(html, /8.5 MB/);
  assert.match(html, /删除 27 行/);
  assert.match(html, /36 小时/);
  assert.match(html, /1,034,400 – 1,069,200/);
  assert.match(render(usage, false), /65.2 MB/);
  assert.match(render({ ...usage, last_cleanup_at: null }), /尚无成功记录/);
  assert.match(render({ status: 'missing' }), /尚未安装容量查询函数/);
  const unavailable = render({ status: 'unavailable' });
  assert.match(unavailable, /暂时无法读取/);
  assert.doesNotMatch(unavailable, /实测|0 B|删除 [0-9]+ 行|Pages KV/);
});
