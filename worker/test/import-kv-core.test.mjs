import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importKvCore } from '../../scripts/import-kv-core.mjs';
import { hashPassword, verifyPassword } from '../src/auth/password.ts';
import { createSupabaseBinding } from '../src/platform/supabase.ts';
import { hashAgentToken } from '../src/utils/client.ts';
import { fakeRpc, mockProject } from '../test-support/supabase-rpc.mjs';
import { createTestDatabase, pgAvailable } from '../test-support/supabase-db.mjs';
import { createHarness } from './helpers.mjs';

const token = 'fixture-plaintext-token'.padEnd(48, '0');
const core = {
  schema: 1, meta_version: 42, _rev: 12345,
  settings: { site_title: '测试', telegram_bot_token: 'fixture-private-value' },
  users: [{ uuid: 'admin-1', username: 'fixture-user', passwd: await hashPassword('fixture-password'), session_version: 3 }],
  clients: [
    { uuid: 'old-1', name: 'A', hidden: false, token, token_hash: await hashAgentToken(token) },
    { uuid: 'old-2', name: 'B', hidden: true, token_hash: await hashAgentToken('another-' + token) },
  ],
  ping_tasks: [{ id: 1, name: 'Ping', clients: ['old-1'] }], websites: [],
  offline_notifications: [], expiry_notifications: [], load_notifications: [], themes: [],
  seq: { ping_task: 1, website: 0, load_notification: 0 },
};
const original = JSON.stringify(core);
const env = { SUPABASE_URL: 'https://import.example.test', SUPABASE_SECRET_KEY: 'sb_secret_import-fixture' };

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'eo-core-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'core.json');
  await writeFile(path, original, { mode: 0o600 });
  return path;
}

test('core import validates locally before reading credentials or connecting to Supabase', async t => {
  const path = await tempFile(t);
  const calls = fakeRpc(t, () => Response.json(true));
  const noCredentials = new Proxy({}, { get() { throw new Error('credential access'); } });
  const summary = await importKvCore([path], noCredentials);
  assert.match(summary, /2 个节点/);
  assert.doesNotMatch(summary, /fixture/);
  await assert.rejects(importKvCore([], env), /用法/);
  await assert.rejects(importKvCore([path, '--force'], env), /用法/);
  for (const bad of [
    { schema: 2 }, { users: [] }, { users: [{ ...core.users[0], passwd: 'fixture-plain' }] },
    { settings: [] }, { clients: [core.clients[0], core.clients[0]] },
    { clients: [{ ...core.clients[0], token_hash: core.clients[1].token_hash }] },
    { clients: [{ ...core.clients[1], token_hash: '' }] },
    { ping_tasks: [null] }, { seq: {} }, { websites: [{}] }, { node_history: [] },
  ]) {
    await writeFile(path, JSON.stringify({ ...core, ...bad }));
    await assert.rejects(importKvCore([path, '--apply'], noCredentials), /校验失败/);
  }
  for (const bad of ['{"secret":"fixture-value"', 'fixture'.repeat(140_000), Buffer.of(0xff)]) {
    await writeFile(path, bad);
    await assert.rejects(importKvCore([path, '--apply'], noCredentials), error => {
      assert.match(error.message, /UTF-8 JSON/);
      assert.doesNotMatch(error.message, /fixture/);
      return true;
    });
  }
  assert.equal(calls.length, 0);
});

test('core import preserves existing credentials and only invokes insert-if-empty with --apply', async t => {
  const path = await tempFile(t);
  const calls = fakeRpc(t, () => Response.json(calls.length === 1));
  const result = await importKvCore([path, '--apply'], env);
  assert.doesNotMatch(result, /fixture/);
  assert.equal(calls[0].method, 'eo_monitor_import_core');
  assert.deepEqual(calls[0].args, { p_value: original });
  const saved = JSON.parse(calls[0].args.p_value);
  assert.equal(await verifyPassword('fixture-password', saved.users[0].passwd), true);
  assert.equal(saved.clients[1].token_hash, await hashAgentToken('another-' + token));
  await assert.rejects(importKvCore([path, '--apply'], env), /未覆盖/);
  assert.equal(calls.length, 2);
});

test('a real core document keeps login and existing Agent access after import', async t => {
  const path = await tempFile(t);
  const source = await createHarness();
  let client;
  try {
    await source.setupAdmin();
    client = await source.addClient();
    await writeFile(path, source.memory.data.get('core'));
  } finally {
    source.restore();
  }
  const { data } = mockProject(t);
  await importKvCore([path, '--apply'], env);
  assert.deepEqual([...data.keys()], ['eo_636f7265']);
  const rpc = globalThis.fetch;
  const target = await createHarness({ EDGEONE: true, MONITOR_BACKEND: 'supabase', MONITOR_KV: createSupabaseBinding(env) });
  target.setFetch(rpc);
  try {
    const login = await target.call('POST', '/api/login', { body: { username: 'admin', password: 'admin123456' } });
    assert.equal(login.status, 200);
    const clients = await target.call('GET', '/api/admin/clients');
    assert.equal(clients.json[0].uuid, client.uuid);
    const policy = await target.agent('GET', '/api/clients/policy', client.token);
    assert.equal(policy.status, 200);
  } finally {
    target.restore();
  }
});

test('PostgreSQL import refuses a nonempty destination, repeats and unprivileged calls', { skip: !pgAvailable }, t => {
  const { query } = createTestDatabase(t);
  const call = (role, raw) => query('set role ' + role + "; select public.eo_monitor_import_core('" + raw + "');");
  for (const role of ['anon', 'authenticated']) assert.throws(() => call(role, original), /permission denied/);
  assert.throws(() => call('service_role', '{}'), /Invalid EO core/);
  query("set role service_role; select public.eo_monitor_put('eo_00','existing');");
  assert.equal(call('service_role', original), 'f');
  assert.equal(query('select value from eo_monitor.documents;'), 'existing');
  query("set role service_role; select public.eo_monitor_delete('eo_00');");
  assert.equal(call('service_role', original), 't');
  assert.equal(call('service_role', original.replace('fixture-user', 'changed')), 'f');
  assert.equal(query("select value from eo_monitor.documents where key='eo_636f7265';"), original);
  assert.equal(query('select count(*) from eo_monitor.documents;'), '1');
});
