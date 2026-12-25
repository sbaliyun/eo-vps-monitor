import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, pgAvailable } from '../test-support/supabase-db.mjs';

test('capacity is private, read-only and reports the last successful heartbeat sweep', { skip: !pgAvailable }, t => {
  const { query, migrate } = createTestDatabase(t);
  const snapshot = () => JSON.parse(query(`
    begin read only;
    set local role service_role;
    select public.eo_monitor_capacity();
    commit;
  `));
  for (const role of ['anon', 'authenticated']) {
    assert.throws(() => query(`set role ${role}; select public.eo_monitor_capacity();`), /permission denied/);
  }
  assert.equal(query(`select provolatile = 's' and not prosecdef from pg_proc
    where oid = 'public.eo_monitor_capacity()'::regprocedure;`), 't');

  query(`
    insert into eo_monitor.documents(key, value) values ('eo_6e6f64655f61', '{}');
    insert into eo_monitor.history(node_key, kind, task_id, sample_sec, payload, expires_sec)
      values ('eo_6e6f64655f61', 'fine', 0, 1, '[]', 1),
             ('eo_6e6f64655f61', 'fine', 0, 2, '[]', 4102444800);
    -- Size inspection must work without SELECT on either business table.
    revoke select on eo_monitor.documents, eo_monitor.history from service_role;
  `);
  const initial = snapshot();
  assert.deepEqual(Object.keys(initial).sort(), [
    'database_bytes', 'documents_bytes', 'history_bytes', 'last_cleanup_at', 'last_deleted', 'measured_at',
  ]);
  assert.equal(initial.last_cleanup_at, null); // The initial checkpoint is -infinity.
  assert.equal(initial.last_deleted, 0);
  assert.ok(Number.isFinite(Date.parse(initial.measured_at)));
  for (const table of ['documents', 'history']) {
    const bytes = Number(query(`select pg_total_relation_size('eo_monitor.${table}');`));
    assert.ok(bytes > 0);
    assert.equal(initial[table + '_bytes'], bytes);
  }
  assert.ok(Number.isSafeInteger(initial.database_bytes));
  assert.ok(initial.database_bytes > initial.documents_bytes + initial.history_bytes);
  assert.equal(query('select count(*) from eo_monitor.history;'), '2');

  assert.equal(query(`
    grant select on eo_monitor.documents, eo_monitor.history to service_role;
    set role service_role;
    select public.eo_monitor_put('eo_6c765f61', '{"t":1}');
  `), 't');
  const swept = snapshot();
  assert.equal(swept.last_deleted, 1);
  assert.equal(query('select count(*) from eo_monitor.history;'), '1');
  assert.ok(Date.parse(swept.last_cleanup_at) <= Date.parse(swept.measured_at));
  migrate();
  assert.equal(snapshot().last_cleanup_at, swept.last_cleanup_at);
});
