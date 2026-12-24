import assert from 'node:assert/strict';
import test from 'node:test';
import { createSupabaseBinding, isSupabaseBinding } from '../src/platform/supabase.ts';
import { EdgeOneKvDriver, KvSession, edgeOneKvKey } from '../src/platform/kv.ts';
import { createAppServices } from '../src/platform/context.ts';
import { fakeRpc, mockProject } from '../test-support/supabase-rpc.mjs';

const env = {
  SUPABASE_URL: 'https://project.example.test/',
  SUPABASE_SECRET_KEY: 'sb_secret_local-fixture',
};

test('Supabase reads, writes and deletes the same physical keys as EO KV', async t => {
  const { calls, data } = mockProject(t);
  const binding = createSupabaseBinding(env);
  assert.equal(isSupabaseBinding(binding), true);
  assert.equal(isSupabaseBinding({ backend: 'supabase' }), false);
  assert.equal(isSupabaseBinding(undefined), false);
  const driver = new EdgeOneKvDriver(binding);
  const logical = 'node_中文😀';
  const physical = edgeOneKvKey(logical);
  const value = '{"test":"原样保留","big":9876543210123456}';
  assert.equal(await driver.get(logical), null);
  await driver.put(logical, value);
  assert.equal(data.get(physical), value);
  assert.equal(await driver.get(logical), value);
  await driver.delete(logical);
  assert.equal(await driver.get(logical), null);
  assert.deepEqual(calls[1].args, { p_key: physical, p_value: value });
  for (const { url, method, init } of calls) {
    assert.equal(url.href, 'https://project.example.test/rest/v1/rpc/' + method);
    assert.equal(init.headers.apikey, env.SUPABASE_SECRET_KEY);
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
  }
});

test('parallel snapshots batch and deduplicate reads; the 128-key boundary never sends empty RPCs', async t => {
  const { calls, data } = mockProject(t);
  const binding = createSupabaseBinding(env);
  const keys = Array.from({ length: 130 }, (_, i) => edgeOneKvKey('lv_' + i));
  data.set(keys[0], '');
  data.set(keys[127], 'near boundary');
  data.set(keys[129], 'last');
  const values = await Promise.all([...keys, keys[129]].map(key => binding.get(key)));
  assert.deepEqual(calls.map(c => c.args.p_keys), [keys.slice(0, 128), keys.slice(128)]);
  assert.deepEqual(values, [...keys, keys[129]].map(key => data.get(key) ?? null));
  await Promise.all(keys.slice(0, 128).map(key => binding.get(key)));
  assert.equal(calls.length, 3);
});

test('only the same project and same key may reuse cached documents', async t => {
  const calls = fakeRpc(t, (_, args, origin) => Response.json({ [args.p_keys[0]]: origin }));
  const first = createSupabaseBinding(env);
  const same = createSupabaseBinding({ ...env, SUPABASE_URL: 'https://project.example.test' });
  assert.equal(same, first);
  const kv = binding => createAppServices({ MONITOR_KV: binding }, undefined).kv;
  const read = binding => kv(binding).get('core', { maxAgeMs: 60_000 });
  assert.equal(await read(first), 'https://project.example.test');
  assert.equal(await read(same), 'https://project.example.test');
  assert.equal(calls.length, 1);
  const rotated = createSupabaseBinding({ ...env, SUPABASE_SECRET_KEY: 'sb_secret_second' });
  const other = createSupabaseBinding({ ...env, SUPABASE_URL: 'https://second.example.test' });
  assert.notEqual(rotated, first);
  assert.deepEqual(await Promise.all([read(rotated), read(other)]),
    ['https://project.example.test', 'https://second.example.test']);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].init.headers.apikey, 'sb_secret_second');
});

test('legacy service role keys use bearer auth; publishable, anon and malformed configuration fail closed', async t => {
  const { calls } = mockProject(t);
  const legacy = role => 'header.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.test';
  const token = legacy('service_role');
  const binding = createSupabaseBinding({ ...env, SUPABASE_SECRET_KEY: token });
  await binding.get('eo_00');
  assert.equal(calls[0].init.headers.apikey, token);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + token);
  for (const SUPABASE_SECRET_KEY of ['', 'sb_publishable_invalid', legacy('anon'), 'bad.token.structure']) {
    assert.throws(() => createSupabaseBinding({ ...env, SUPABASE_SECRET_KEY }), /SUPABASE_SECRET_KEY/);
  }
  for (const SUPABASE_URL of ['', 'http://example.test', 'https://user:pw@example.test', 'https://example.test/api',
    'https://example.test?token=secret', 'https://example.test#fragment']) {
    assert.throws(() => createSupabaseBinding({ ...env, SUPABASE_URL }), /SUPABASE_URL/);
  }
  await assert.rejects(binding.rpc('../invalid', {}), /RPC/);
  assert.equal(calls.length, 1);
});

test('failed Supabase reads reject the whole batch without leaking database errors or interpreting errors as missing data', async t => {
  let reply = () => new Response('sensitive-database-doc', { status: 403 });
  const calls = fakeRpc(t, () => reply());
  const binding = createSupabaseBinding(env);
  const results = await Promise.allSettled([binding.get('eo_00'), binding.get('eo_01')]);
  assert.equal(calls.length, 1);
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /HTTP 403/);
    assert.doesNotMatch(result.reason.stack, /sensitive|sb_secret_/);
  }
  for (reply of [
    () => new Response('sensitive-database-doc'),
    () => Response.json({ message: 'sensitive-database-doc' }),
    () => Response.json({ eo_00: { value: 'sensitive-database-doc' } }),
    () => Response.json(null),
    () => { throw new Error('sensitive-database-doc'); },
  ]) {
    await assert.rejects(binding.get('eo_00'), error => {
      assert.equal(error.name, 'KvUnavailableError');
      assert.doesNotMatch(error.stack, /sensitive|sb_secret_/);
      return true;
    });
  }
  reply = () => Response.json(false);
  const driver = new EdgeOneKvDriver(binding);
  const kv = new KvSession(driver);
  await assert.rejects(kv.put('core', 'sensitive-database-doc'));
  assert.equal(kv.peek('core'), undefined);
  assert.equal(kv.cached('core'), undefined);
  await assert.rejects(kv.delete('core'));
});
