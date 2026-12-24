import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { buildTestProject } from '../test-support/edgeone-project.mjs';
import { fakeRpc } from '../test-support/supabase-rpc.mjs';
import { sampleReport } from './helpers.mjs';
import { createWorkerLoader } from '../test-support/worker-module.mjs';
import { createTestDatabase, pgAvailable } from '../test-support/supabase-db.mjs';

const { load } = createWorkerLoader();
const {
  appendGpuSnapshot, appendPingResults, appendRecords, emptyNodeDoc, loadMetricWindowStats,
  mutateNodeDoc, queryGpu, queryPing, queryRecords, readNodeDoc,
} = load('worker/src/store/history.ts');
const uuid = 'node-a';
const key = 'eo_' + Buffer.from('node_' + uuid).toString('hex');
const start = Math.floor(Date.now() / 600_000) * 600_000;
const rules = ['cpu', 'load', 'temp', 'ram', 'disk'].map((metric, i) => ({
  id: i + 1, metric, interval_min: 240, threshold: 50,
}));
const options = (nowMs, tasks = [1]) => ({
  nowMs, retentionHours: 72, pingRetentionHours: 48, pingTaskIds: tasks, rules,
});
const app = (rpc, nowMs = start) => ({ env: { MONITOR_KV: { backend: 'supabase', rpc } }, now: () => nowMs });
const json = value => JSON.parse(JSON.stringify(value));

function append(doc, nowMs, i = 0) {
  const record = {
    cpu: 71 + i, temp: i ? 50 : null, load: null,
    disk: 10, disk_total: i ? 0 : 10, ram: 400, ram_total: 1000,
  };
  const changed = appendRecords(doc, [{ timeMs: nowMs, record }], { nowMs, intervalSec: 60, retentionHours: 72 });
  appendPingResults(doc, [{ taskId: 1, timeMs: nowMs, value: 10 + i }],
    { nowMs, intervalSec: 60, retentionHours: 48 });
  appendGpuSnapshot(doc, nowMs, [{
    device_index: 0, device_name: "GPU '显卡'", mem_total: 1234, mem_used: 321, utilization: 50, temperature: 42,
  }], 72);
  return changed;
}

test('Supabase report sends only new points and retries a stale version without duplicate alerts', async () => {
  const calls = [];
  let head;
  let attempts = 0;
  let notified = 0;
  const client = app(async (name, body) => {
    calls.push([name, json(body)]);
    if (name === 'eo_monitor_history_read') {
      assert.equal(body.p_query.mode, 'ingest');
      return head ? { head: json(head), version: String(attempts) } : {};
    }
    assert.equal(name, 'eo_monitor_history_append');
    attempts++;
    if (attempts === 2) return false;
    head = json(body.p_head);
    return true;
  });
  for (let i = 0; i < 150; i++) {
    const nowMs = start + i * 60_000;
    await mutateNodeDoc(client, uuid, options(nowMs), async doc => {
      if (i === 1 && !doc.load_alerts['1']) {
        notified++;
        doc.load_alerts['1'] = nowMs;
      }
      return append(doc, nowMs);
    });
  }
  assert.equal(notified, 1);
  assert.equal(attempts, 151);
  for (const [, body] of calls.filter(([name]) => name.endsWith('_append'))) {
    assert.equal(body.p_rows.filter(([kind]) => kind === 'fine').length, 1);
    assert.equal(body.p_rows.filter(([kind]) => kind === 'ping').length, 1);
    assert.equal(body.p_head.fine, undefined);
    assert.equal(body.p_head.coarse, undefined);
    assert.equal(body.p_head.ping, undefined);
    assert.ok(JSON.stringify(body.p_head).length < 1024);
  }
});

function pgRpc(query) {
  const quote = x => "'" + String(x).replaceAll("'", "''") + "'";
  const literal = x => quote(JSON.stringify(x)) + '::jsonb';
  return async (name, p) => {
    let sql;
    if (name === 'eo_monitor_agent_context') {
      sql = name + '(' + quote(p.p_hash) + ',' + quote(p.p_mode) + ')';
    } else if (name === 'eo_monitor_get_many') {
      sql = name + '(array[' + p.p_keys.map(quote).join(',') + ']::text[])';
    } else if (name === 'eo_monitor_put') {
      sql = name + '(' + quote(p.p_key) + ',' + quote(p.p_value) + ')';
    } else if (name === 'eo_monitor_history_read') {
      sql = name + '(' + [quote(p.p_key), literal(p.p_query), p.p_now].join(',') + ')';
    } else {
      assert.equal(name, 'eo_monitor_history_append');
      sql = name + '(' + [
        quote(p.p_key), p.p_version === null ? 'null' : quote(p.p_version),
        literal(p.p_head), literal(p.p_rows), p.p_now, p.p_keep, p.p_keep_ping,
        p.p_tasks === null ? 'null' : 'array[' + p.p_tasks.join(',') + ']::bigint[]',
      ].join(',') + ')';
    }
    return JSON.parse(query('set role service_role; select to_json(public.' + sql + ');'));
  };
}

test('PostgreSQL history matches KV charts and load alerts across import, CAS, expiry and deletion',
  { skip: !pgAvailable }, async t => {
    const { query } = createTestDatabase(t);
    const rpc = pgRpc(query);
    const expected = emptyNodeDoc(uuid);
    append(expected, start);
    const value = JSON.stringify(expected).replaceAll("'", "''");
    query("select public.eo_monitor_put('" + key + "', '" + value + "');");
    const doc = await readNodeDoc(app(rpc), uuid);
    assert.deepEqual(json(doc), json(expected));

    for (const i of [1, 2, 10, 11]) {
      const nowMs = start + i * 60_000;
      append(expected, nowMs, i);
      await mutateNodeDoc(app(rpc), uuid, options(nowMs), async (current, previous) => {
        append(current, nowMs, i);
        for (const rule of rules) {
          const args = [nowMs - rule.interval_min * 60_000, nowMs, rule.metric, rule.threshold];
          assert.deepEqual(json(loadMetricWindowStats(current, ...args, previous[rule.id])),
            json(loadMetricWindowStats(expected, ...args)));
        }
      });
    }

    const now = start + 11 * 60_000;
    const client = app(rpc, now);
    const actual = await readNodeDoc(client, uuid);
    assert.deepEqual(json(queryRecords(actual, start, now, 100)), json(queryRecords(expected, start, now, 100)));
    assert.deepEqual(json(queryPing(actual, 1, { limit: 100 })), json(queryPing(expected, 1, { limit: 100 })));
    assert.deepEqual(json(queryGpu(actual, start, now, 100)), json(queryGpu(expected, start, now, 100)));
    assert.deepEqual(json(actual.ping_coarse), json(expected.ping_coarse));
    assert.deepEqual(json(actual.coarse), json(expected.coarse));

    const recent = await readNodeDoc(client, uuid, { mode: 'recent', limit: 2 });
    assert.deepEqual(json(recent.fine.t), json(expected.fine.t.slice(-2)));
    assert.equal(recent.gpu.t.length, 0);
    const ping = await readNodeDoc(client, uuid, { mode: 'ping', since: now / 1000, ids: [1] });
    assert.deepEqual(json(ping.ping[1].t), [now / 1000]);
    assert.equal(ping.fine.t.length, 0);
    const stale = await rpc('eo_monitor_history_read', {
      p_key: key, p_query: { mode: 'ingest', rules: [] }, p_now: now / 1000,
    });
    assert.deepEqual(stale.rows, []);
    assert.equal(stale.head.fine, undefined);
    assert.equal(stale.head._import, false);

    await mutateNodeDoc(client, uuid, options(now, []), async current => {
      assert.equal(appendRecords(current, [{ timeMs: now, record: {} }],
        { nowMs: now, intervalSec: 60, retentionHours: 72 }), false);
    });
    assert.equal(await rpc('eo_monitor_history_append', {
      p_key: key, p_version: stale.version, p_head: stale.head, p_rows: [],
      p_tasks: [1], p_keep: 72 * 3600, p_keep_ping: 48 * 3600, p_now: now / 1000,
    }), false);
    const count = where => Number(query('select count(*) from eo_monitor.history where ' + where));
    assert.equal(count("kind like 'ping%'"), 0);
    const expired = await readNodeDoc(app(rpc, now + 5 * 3600_000), uuid);
    assert.equal(expired.fine.t.length, 0);
    assert.equal(expired.coarse.t.length, 1);

    const shortened = { ...options(now, []), retentionHours: 1 };
    await mutateNodeDoc(client, uuid, shortened, async () => {});
    assert.equal(count("kind = 'coarse' and expires_sec = sample_sec + 3600"), 1);
    const next = now + 74 * 3600_000;
    await mutateNodeDoc(client, 'other', options(next), async current => append(current, next));
    // Expired rows are hidden even before the hourly global cleanup.
    assert.ok(count("node_key = '" + key + "'") > 0);
    const hidden = await readNodeDoc(app(rpc, next), uuid);
    assert.equal(queryRecords(hidden, start, next, 100).length, 0);
    assert.equal(hidden.gpu.t.length, 0);
    await mutateNodeDoc(client, uuid, options(next), async current => append(current, next));
    assert.ok(count("node_key = '" + key + "'") > 0);
    query("select public.eo_monitor_delete('" + key + "');");
    assert.equal(count("node_key = '" + key + "'"), 0);
    for (const role of ['anon', 'authenticated']) {
      for (const sql of [
        '* from eo_monitor.history',
        "public.eo_monitor_history_read('x', '{}', 0)",
        "public.eo_monitor_history_append('x',null,'{}','[]',0,3600,3600,'{}')",
      ]) assert.throws(() => query('set role ' + role + '; select ' + sql), /permission denied/);
    }
  });

test('built Cloud report and chart routes use incremental PostgreSQL RPCs', { skip: !pgAvailable }, async t => {
  const { query } = createTestDatabase(t);
  const rpc = pgRpc(query);
  const token = 'synthetic-agent-token-history-0123456789abcdef';
  const token_hash = 'sha256:' + createHash('sha256').update(token).digest('hex');
  await rpc('eo_monitor_put', {
    p_key: 'eo_636f7265',
    p_value: JSON.stringify({
      clients: [{ uuid, name: 'test', token_hash, hidden: false }],
      settings: { record_enabled: 'true' },
      ping_tasks: [{ id: 1, all_clients: true, clients: [] }],
    }),
  });
  const env = {
    SUPABASE_URL: 'https://history.example.test', SUPABASE_SECRET_KEY: 'sb_secret_history-fixture',
    JWT_SECRET: 'history-test-jwt-key-0123456789abcdef',
    ADMIN_RECOVERY_KEY: 'history-test-recovery-key-0123456789abcdef',
  };
  const project = await buildTestProject(env);
  const { onRequest } = await import(pathToFileURL(project + '/cloud-functions/api/[[path]].js').href);
  const calls = fakeRpc(t, async (name, args) => Response.json(await rpc(name, args)));
  const call = async (path, reports) => {
    const request = new Request('https://monitor.example.test/api/' + path, reports ? {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reports }),
    } : {});
    const response = await onRequest({ request, env, clientIp: '192.0.2.60' });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const now = Date.now() - 1000;
  const reports = [0, 1, 2, 3].map(i => sampleReport({
    timestamp: now - (3 - i) * 130_000, cpu: 10 + i, ping_results: [{ task_id: 1, value: 30 + i }],
  }));
  assert.equal((await call('clients/report', reports.slice(0, 2))).persisted, true);
  assert.equal((await call('clients/report', reports.slice(2))).persisted, true);
  assert.deepEqual((await call('recent/' + uuid + '?limit=2')).map(x => x.cpu), [12, 13]);
  const range = '&start=' + new Date(now - 3600_000).toISOString() + '&end=' + new Date(now).toISOString();
  assert.deepEqual((await call('records/load?uuid=' + uuid + range)).map(x => x.cpu), [10, 11, 12, 13]);
  const ping = await call('records/ping/batch?uuid=' + uuid + '&task_specs=1:10:120');
  assert.deepEqual(ping[1].map(x => x.value), [30, 31, 32, 33]);
  assert.deepEqual(calls.filter(c => c.method === 'eo_monitor_history_read').map(c => c.args.p_query.mode),
    ['ingest', 'ingest', 'recent', 'load', 'ping']);
});
