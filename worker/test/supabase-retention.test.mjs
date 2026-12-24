import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, pgAvailable } from '../test-support/supabase-db.mjs';

test('a live write sweeps all expired samples once per hour, without losing reports on failure', { skip: !pgAvailable }, t => {
  const { query, migrate } = createTestDatabase(t);
  const heartbeat = time => query(`set role service_role; select public.eo_monitor_put('eo_6c765f61', '{"t":${time}}');`);
  const due = () => query("update eo_monitor.retention set last_success_at = now() - interval '1 hour';");
  const count = () => Number(query('select count(*) from eo_monitor.history;'));
  const expire = () => query('update eo_monitor.history set expires_sec = 1;');
  query(`insert into eo_monitor.documents(key,value) values ('eo_6e6f64655f62','{}'),('eo_636f7265','{}');
    insert into eo_monitor.history(node_key,kind,task_id,sample_sec,payload,expires_sec)
      select 'eo_6e6f64655f62', k, 0, i, '[]', case when i=501 then 4102444800 else 1 end
      from unnest(array['fine','coarse','ping','ping_coarse','gpu']) k, generate_series(1,501) i;
    update eo_monitor.documents set value='{}' where key='eo_636f7265';`);
  assert.equal(count(), 2505);
  assert.equal(heartbeat(1), 't');
  assert.equal(count(), 5);
  assert.equal(query('select last_deleted from eo_monitor.retention;'), '2500');
  expire();
  migrate(); // reapplying the schema must not reset the one-hour cooldown
  assert.equal(heartbeat(2), 't');
  assert.equal(count(), 5);
  due();
  query('revoke delete on eo_monitor.history from service_role;');
  assert.equal(heartbeat(3), 't');
  assert.equal(query("select value::jsonb->>'t' from eo_monitor.documents where key='eo_6c765f61';"), '3');
  assert.equal(count(), 5);
  query('grant delete on eo_monitor.history to service_role;');
  assert.equal(heartbeat(4), 't');
  assert.equal(count(), 0);
  assert.equal(query('select count(*) from eo_monitor.documents;'), '3');
  for (const role of ['anon', 'authenticated']) {
    assert.throws(() => query('set role ' + role + '; select * from eo_monitor.retention;'), /permission denied/);
  }
});
