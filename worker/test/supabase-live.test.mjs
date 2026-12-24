import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerLoader } from '../test-support/worker-module.mjs';
import { createAppServices } from '../src/platform/context.ts';
import { edgeOneKvKey } from '../src/platform/kv.ts';
import { createSupabaseBinding } from '../src/platform/supabase.ts';
import { mockProject } from '../test-support/supabase-rpc.mjs';

const { load } = createWorkerLoader();
const { readLiveState, readLiveEntries, writeLiveEntry, pruneLiveEntries } = load('worker/src/store/live.ts');

test('Supabase live reads batch every node, even for the admin/regions path, and write only the node row', async t => {
  const { data, calls } = mockProject(t);
  const binding = createSupabaseBinding({ SUPABASE_URL: 'https://live.example.test', SUPABASE_SECRET_KEY: 'sb_secret_mock' });
  const make = () => createAppServices({ EDGEONE: true, MONITOR_KV: binding }, undefined);
  const core = { clients: Array.from({ length: 130 }, (_, i) => ({ uuid: 'n' + i })) };
  data.set(edgeOneKvKey('core'), JSON.stringify(core));
  const key = edgeOneKvKey('lv_n124');
  data.set(key, '{"t":2,"m":{"region":"SG"}}');
  const app = make();
  const state = await readLiveState(app, core);
  assert.equal(state.verified.size, 130);
  assert.equal(state.entries.get('n124').m.region, 'SG');
  assert.equal(app.kv.remaining(), 8);
  assert.deepEqual(calls.map(c => c.args.p_keys.length), [128, 2]);
  const admin = await readLiveEntries(make(), null, 60_000);
  assert.equal(admin.get('n124').t, 2);
  assert.equal(calls.length, 3);
  await writeLiveEntry(make(), 'n124', prev => ({ ...prev, t: 3 }));
  assert.deepEqual(calls.slice(3).map(c => c.method), ['eo_monitor_get_many', 'eo_monitor_put']);
  assert.equal(JSON.parse(data.get(key)).m.region, 'SG');
  assert.equal(await pruneLiveEntries(make(), ['n124']), 1);
  assert.equal(data.has(key), false);
  assert.equal(data.size, 1);
  assert.ok(calls.every(c => !JSON.stringify(c.args).includes('eo_6c6976655f')));
});
