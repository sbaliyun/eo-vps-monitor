import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, pgAvailable } from '../test-support/supabase-db.mjs';

test('PostgreSQL documents stay private and survive migration replays', { skip: !pgAvailable }, t => {
  const { query, migrate } = createTestDatabase(t);
  const call = sql => query('set role service_role; select public.' + sql + ';');
  const core = 'eo_636f7265';
  const live = 'eo_6c765f78';
  const original = '{"中文":"监控","int":9876543210123456}';
  assert.equal(call("eo_monitor_put('" + core + "','" + original + "')"), 't');
  migrate();
  assert.deepEqual(JSON.parse(call("eo_monitor_get_many(array['eo_00','" + core + "'])")), { [core]: original });
  assert.equal(call("eo_monitor_put('" + live + "', '{\"t\":5}')"), 't');
  assert.equal(call("eo_monitor_put('" + live + "', '{\"t\":1}')"), 'f');
  assert.equal(call("eo_monitor_put('" + live + "', '{\"t\":5,\"m\":{}}')"), 't');
  assert.deepEqual(JSON.parse(call("eo_monitor_get_many(array['" + core + "','" + live + "'])")),
    { [core]: original, [live]: '{"t":5,"m":{}}' });

  for (const role of ['anon', 'authenticated']) {
    const denied = sql => assert.throws(() => query('set role ' + role + '; select ' + sql + ';'), /permission denied/);
    denied('* from eo_monitor.documents');
    denied("public.eo_monitor_get_many(array['eo_00'])");
    denied("public.eo_monitor_put('eo_00','x')");
    denied("public.eo_monitor_delete('eo_00')");
  }
  assert.equal(query("select relrowsecurity from pg_class where oid = 'eo_monitor.documents'::regclass;"), 't');
  assert.throws(() => call("eo_monitor_put('bad','x')"), /check constraint/);
  assert.throws(() => call("eo_monitor_put('eo_00', repeat('界',307201))"), /check constraint/);
  assert.equal(call("eo_monitor_delete('" + core + "')"), 't');
  assert.equal(call("eo_monitor_delete('" + core + "')"), 't');
  assert.deepEqual(JSON.parse(call("eo_monitor_get_many(array['" + core + "'])")), {});
});
