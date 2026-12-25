import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { buildTestProject } from '../test-support/edgeone-project.mjs';
import { createTestDatabase, pgAvailable } from '../test-support/supabase-db.mjs';
import { fakeRpc } from '../test-support/supabase-rpc.mjs';
import { sampleReport } from './helpers.mjs';

const token = 'fixture-token-agent-context-0123456789';
const hash = 'sha256:' + createHash('sha256').update(token).digest('hex');
const key = name => 'eo_' + Buffer.from(name).toString('hex');
const quote = text => "'" + String(text).replaceAll("'", "''") + "'";
const env = {
  SUPABASE_URL: 'https://agent-context.example.test', SUPABASE_SECRET_KEY: 'sb_secret_agent-context-fixture',
  JWT_SECRET: 'agent-context-test-jwt-0123456789abcdef',
  ADMIN_RECOVERY_KEY: 'agent-context-test-recovery-0123456789abcdef',
};

async function monitor(t, rpc) {
  const project = await buildTestProject(env);
  const { onRequest } = await import(pathToFileURL(project + '/cloud-functions/api/[[path]].js').href);
  const calls = fakeRpc(t, rpc);
  async function request({ bearer = token, inline = false, report, status = 200 } = {}) {
    const headers = { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' };
    if (inline) headers['X-Agent-Policy'] = 'inline-v1';
    const route = report ? 'report' : 'policy';
    const input = new Request('https://monitor.example.test/api/clients/' + route, {
      method: report ? 'POST' : 'GET', headers, body: JSON.stringify(report),
    });
    const response = await onRequest({ request: input, env, clientIp: '192.0.2.80' });
    const output = await response.json();
    assert.equal(response.status, status, JSON.stringify(output));
    assert.doesNotMatch(JSON.stringify(output), /private-marker|sha256:|fixture-token/);
    return output;
  }
  return { calls, request };
}

test('only a missing RPC permits fallback to legacy credential checks', async t => {
  const cfg = { clients: [{ uuid: 'a', token_hash: hash }], settings: { record_enabled: 'false' } };
  const docs = new Map([[key('core'), JSON.stringify(cfg)]]);
  let reply = () => Response.json({ code: 'PGRST202' }, { status: 404 });
  const { request, calls } = await monitor(t, (method, args) => {
    if (method === 'eo_monitor_agent_context') return reply();
    if (method === 'eo_monitor_get_many') {
      return Response.json(Object.fromEntries(args.p_keys.filter(k => docs.has(k)).map(k => [k, docs.get(k)])));
    }
    assert.equal(method, 'eo_monitor_put');
    docs.set(args.p_key, args.p_value);
    return Response.json(true);
  });
  const report = sampleReport({ inline_policy: true });
  assert.equal((await request({ report })).success, true);
  assert.equal(JSON.parse(docs.get(key('lv_a'))).inline_policy, false);
  assert.equal((await request({ report, inline: true })).policy.report_interval_sec, 180);
  assert.equal(JSON.parse(docs.get(key('lv_a'))).inline_policy, true);
  const n = calls.length;
  reply = () => Response.json(null);
  await request({ report, status: 401 });
  reply = () => Response.json({ code: 'unknown' }, { status: 404 });
  await request({ report, status: 500 });
  reply = () => Response.json({ client: { uuid: 'a' } });
  await request({ report, status: 500 });
  assert.deepEqual(calls.slice(n).map(c => c.method), Array(3).fill('eo_monitor_agent_context'));
});

test('private Agent projection preserves probe routing, heartbeat metadata and legacy ACKs', { skip: !pgAvailable }, async t => {
  const { query, migrate } = createTestDatabase(t);
  migrate();
  const call = sql => JSON.parse(query('set role service_role; select coalesce(to_json(public.' + sql + "), 'null'::json);"));
  const put = (name, value) => call('eo_monitor_put(' + quote(key(name)) + ',' + quote(JSON.stringify(value)) + ')');
  const get = name => JSON.parse(call('eo_monitor_get_many(array[' + quote(key(name)) + '])')[key(name)]);
  const auth = (mode, digest = hash) => call('eo_monitor_agent_context(' + quote(digest) + ',' + quote(mode) + ')');
  for (const role of ['anon', 'authenticated']) {
    assert.throws(() => query('set role ' + role + "; select public.eo_monitor_agent_context('x','inline');"), /permission denied/);
  }
  const site = (id, mode, agents = []) => ({
    id, config_revision: crypto.randomUUID(), name: 'site-' + id, url: 'https://site' + id + '.example.test',
    enabled: true, method: 'GET', agent_probe_mode: mode, agent_probe_clients: agents, agent_probe_limit: 3,
    expected_status_min: 200, expected_status_max: 299, interval_sec: 120, timeout_sec: 5, sort_order: id,
  });
  const cfg = {
    users: [{ password_hash: 'private-marker' }], settings: { telegram_bot_token: 'private-marker', record_enabled: 'false' },
    clients: [
      { uuid: 'a', name: 'A', token_hash: hash, token, sort_order: 2, traffic_reset_day: 7 },
      { uuid: 'b', name: 'B', token: 'private-marker', sort_order: 2, seed: { region: 'EU' } },
      { uuid: 'c', name: 'C', sort_order: 0, hidden: true },
    ],
    load_notifications: [{ id: 8, clients: ['b'], name: 'private-marker' }, { id: 9, clients: [] }],
    ping_tasks: [{ id: 11, clients: ['a'], all_clients: false }, { id: 12, name: 'private-marker', clients: ['b'] }],
    websites: [site(1, 'selected', ['a']), site(2, 'country_auto'), site(3, 'off'), site(4, 'selected', ['b'])],
  };
  put('core', cfg);
  const heartbeat = { t: Date.now() - 100, exp: Date.now() + 60000, h: 42,
    r: { note: 'private-marker' }, m: { os: 'test', region: 'EU', features: ['ssl_cert'] } };
  for (const uuid of ['a', 'b', 'c']) put('lv_' + uuid, heartbeat);
  put('maint', { last_run_at: Date.now() });
  assert.equal(auth('inline', hash.slice(0, -2) + 'ab'), null);
  assert.equal(auth('bad-mode'), null);
  const projection = auth('inline');
  assert.doesNotMatch(JSON.stringify(projection), /private-marker|sha256:|fixture-token/);
  assert.deepEqual(projection.ping_ids, [11, 12]);
  assert.deepEqual(projection.rule_ids, [8, 9]);
  assert.deepEqual(projection.ping_tasks.map(t => t.id), [11]);
  assert.deepEqual(projection.load_notifications.map(t => t.id), [9]);
  assert.equal(projection.routing.length, 2);
  const { request, calls } = await monitor(t, (method, args) => {
    if (method === 'eo_monitor_agent_context') return Response.json(auth(args.p_mode, args.p_hash));
    if (method === 'eo_monitor_get_many') {
      return Response.json(call('eo_monitor_get_many(array[' + args.p_keys.map(quote) + '])'));
    }
    assert.equal(method, 'eo_monitor_put');
    return Response.json(call('eo_monitor_put(' + quote(args.p_key) + ',' + quote(args.p_value) + ')'));
  });
  const report = sampleReport();
  const first = await request({ inline: true, report });
  assert.equal(first.success, true);
  assert.equal(first.policy.mode, 'idle');
  assert.equal(first.policy.report_interval_sec, 180);
  assert.equal(first.policy.idle_policy_ttl_sec, 180);
  assert.equal(first.policy.traffic_reset_day, 7);
  assert.deepEqual(first.policy.website_probe_tasks.map(t => [t.id, t.method]), [[1, 'GET'], [2, 'GET'], [3, 'HEAD'], [4, 'HEAD']]);
  assert.ok(calls.some(c => c.args.p_keys?.includes(key('maint'))), 'inline must still trigger maintenance');
  assert.equal(get('lv_a').m.os, 'test');
  assert.equal(get('lv_a').inline_policy, true);
  assert.equal(get('lv_a').h, 42);
  const standalone = await request();
  assert.deepEqual({ ...standalone, timestamp: 0 }, { ...first.policy, timestamp: 0 });
  const legacy = await request({ report });
  assert.equal(get('lv_a').inline_policy, false);
  assert.deepEqual(legacy, { success: true, persisted: false, accepted: 1 });
  cfg.settings.ssl_probe_client = 'off';
  cfg.clients[1].sort_order = 1;
  put('core', cfg);
  put('viewers', { until: Date.now() + 60000 });
  const index = calls.length;
  const active = await request({ inline: true, report });
  assert.equal(active.policy.mode, 'active');
  assert.equal(active.policy.report_interval_sec, 10);
  assert.deepEqual(active.policy.website_probe_tasks.map(t => t.id), [1]);
  assert.deepEqual(calls.slice(index).map(c => c.method), ['eo_monitor_agent_context', 'eo_monitor_put']);
  assert.ok(!calls.some(c => c.args.p_keys?.some(k => [key('core'),key('lv_a'),key('lv_b')].includes(k))));
  const cert = { monitor_id: 3, config_revision: cfg.websites[2].config_revision, cert_expires_at: '2030-12-12T12:12:12Z' };
  await request({ report: { ...report, website_probe_results: [cert] } });
  assert.equal(get('websites').monitors[3].ssl_expires_at, '2030-12-12T12:12:12.000Z');
  cfg.settings.ssl_probe_client = 'a';
  put('core', cfg);
  assert.ok((await request()).website_probe_tasks.some(t => t.id === 3 && t.method === 'HEAD'));
  cfg.clients[0].token_hash = 'revoked';
  put('core', cfg);
  await request({ report, inline: true, status: 401 });
  assert.equal(calls.at(-1).method, 'eo_monitor_agent_context');
});
