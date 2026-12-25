import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { generateToken } from '../src/auth/jwt.ts';
import { edgeOneKvKey } from '../src/platform/kv.ts';
import { buildTestProject } from '../test-support/edgeone-project.mjs';
import { fakeRpc } from '../test-support/supabase-rpc.mjs';
import { createWorkerLoader } from '../test-support/worker-module.mjs';
import { createHarness, sampleReport } from './helpers.mjs';

const snapshot = {
  database_bytes: 25000000, history_bytes: 512000, documents_bytes: 32000,
  last_cleanup_at: '2026-12-24T07:01:02.749986+00:00', last_deleted: 50,
  measured_at: '2026-12-24T07:20:00Z',
};

test('Supabase capacity accepts only validated fields and distinguishes a first run from bad data', () => {
  const { parseSupabaseUsage } = createWorkerLoader().load('worker/src/services/capacity.ts');
  const first = { ...snapshot, last_cleanup_at: null, last_deleted: 0 };
  assert.deepEqual(structuredClone(parseSupabaseUsage({ ...first, status: 'error', secret: 'private' })), { status: 'ok', ...first });
  for (const bad of [
    null, [], {}, { ...snapshot, database_bytes: '25000000' }, { ...snapshot, history_bytes: -1 },
    { ...snapshot, documents_bytes: 0.01 }, { ...snapshot, last_deleted: Number.MAX_SAFE_INTEGER + 1 },
    { ...snapshot, history_bytes: Infinity }, { ...snapshot, last_cleanup_at: '2026-02-31T00:00:00Z' },
    { ...snapshot, measured_at: null }, { ...snapshot, measured_at: '2026' },
  ]) {
    assert.deepEqual(structuredClone(parseSupabaseUsage(bad)), { status: 'unavailable' });
  }
});

test('Cloud capacity is admin-only, batches live rows and keeps policy estimates independent of the optional RPC', async t => {
  const env = {
    SUPABASE_URL: 'https://capacity.example.test', SUPABASE_SECRET_KEY: 'sb_secret_capacity-test',
    JWT_SECRET: 'capacity-test-fixture-0123456789abcdef',
  };
  const project = await buildTestProject(env);
  const { onRequest } = await import(pathToFileURL(project + '/cloud-functions/api/[[path]].js').href);
  const core = {
    users: [{ uuid: 'test-user', username: 'admin', session_version: 1 }],
    settings: { record_enabled: 'false', capacity_daily_view_minutes: '0' },
    clients: ['a', 'b', 'c', 'd'].map(uuid => ({ uuid, name: 'private-marker' })),
    websites: [{ enabled: true, method: 'GET', interval_sec: 120, agent_probe_mode: 'off' }],
  };
  const docs = new Map([[edgeOneKvKey('core'), JSON.stringify(core)]]);
  for (const [uuid, inline_policy] of [['a', true], ['b', false], ['c', 'false']]) {
    docs.set(edgeOneKvKey('lv_' + uuid), JSON.stringify({ t: 5, m: { version: 'private-marker' }, inline_policy }));
  }
  let usage = () => Response.json({ ...snapshot, other: 'private-marker' });
  let failLive = false;
  const calls = fakeRpc(t, (name, args) => {
    if (name === 'eo_monitor_capacity') return usage();
    assert.equal(name, 'eo_monitor_get_many');
    if (failLive && args.p_keys.includes(edgeOneKvKey('lv_a'))) return new Response('private-marker', { status: 503 });
    return Response.json(Object.fromEntries(args.p_keys.filter(key => docs.has(key)).map(key => [key, docs.get(key)])));
  });
  const cookie = 'cf_monitor_session=' + await generateToken('test-user', 'admin', 1, env);
  async function capacity(authenticated = true) {
    const request = new Request('https://monitor.example.test/api/admin/capacity', { headers: authenticated ? { cookie } : {} });
    const res = await onRequest({ request, env });
    assert.equal(res.status, authenticated ? 200 : 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.doesNotMatch(JSON.stringify(body), /private-marker|sb_secret_|kv_reads|kv_writes|kv_storage_bytes/);
    return body;
  }
  await capacity(false);
  assert.equal(calls.length, 0);
  const result = await capacity();
  assert.equal(result.backend, 'supabase');
  assert.equal(result.website_edge_checks_per_day, 720);
  assert.deepEqual(result.supabase_usage, { status: 'ok', ...snapshot });
  assert.deepEqual(result.policy_clients, { inline: 1, separate: 1, unknown: 2 });
  assert.equal(result.estimated_function_requests_per_day, 5 * 480);
  assert.equal(result.estimated_function_requests_max_per_day, 7 * 480);
  assert.equal(result.resource_estimates.find(row => row.key === 'history_points').typical, 0);
  for (const name of ['history_total_bytes', 'estimated_storage_bytes', 'quota_reference']) assert.ok(!(name in result));
  assert.deepEqual(calls.filter(c => c.method === 'eo_monitor_capacity').map(c => c.args), [{}]);
  assert.deepEqual(calls.filter(c => c.method === 'eo_monitor_get_many').map(c => c.args.p_keys),
    [[edgeOneKvKey('core')], core.clients.map(c => edgeOneKvKey('lv_' + c.uuid))]);
  assert.equal(calls.length, 3);

  usage = () => Response.json({ code: 'PGRST202' }, { status: 404 });
  docs.set(edgeOneKvKey('lv_b'), JSON.stringify({ t: 6, inline_policy: true }));
  const missing = await capacity();
  assert.deepEqual(missing.supabase_usage, { status: 'missing' });
  assert.deepEqual(missing.policy_clients, { inline: 2, separate: 0, unknown: 2 });
  usage = () => Response.json({ message: 'private-marker' }, { status: 403 });
  assert.deepEqual((await capacity()).supabase_usage, { status: 'unavailable' });
  failLive = true;
  usage = () => Response.json(snapshot);
  const failed = await capacity();
  assert.deepEqual(failed.policy_clients, { inline: 0, separate: 0, unknown: 4 });
  assert.deepEqual(failed.supabase_usage, { status: 'ok', ...snapshot });
});

test('KV capacity preserves previous fields without additional reads, writes or policy flags', async t => {
  const h = await createHarness();
  t.after(h.restore);
  await h.setupAdmin();
  const { uuid, token } = await h.addClient();
  const report = await h.agent('POST', '/api/clients/report', token, sampleReport());
  assert.equal(report.status, 200);
  assert.ok(!('inline_policy' in JSON.parse(h.memory.data.get('lv_' + uuid))));
  h.worker.resetKvModuleCacheForTests();
  const { json, kvOps } = await h.call('GET', '/api/admin/capacity');
  assert.equal(kvOps, 1);
  assert.equal(json.backend, 'kv');
  assert.ok(json.history_total_bytes > 0 && json.quota_reference.sources.edgeone_kv);
  assert.ok(!('supabase_usage' in json) && !('policy_clients' in json));
});
