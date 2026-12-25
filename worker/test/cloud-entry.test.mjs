import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildEdgeOneOutput, monitorBackend } from '../../scripts/build-edgeone.mjs';
import { buildTestProject } from '../test-support/edgeone-project.mjs';
import { mockProject } from '../test-support/supabase-rpc.mjs';

const buildEnv = { SUPABASE_URL: 'https://build.example.test', SUPABASE_SECRET_KEY: 'sb_secret_build-fixture' };
const env = {
  SUPABASE_URL: 'https://runtime.example.test',
  SUPABASE_SECRET_KEY: 'sb_secret_runtime-fixture',
  JWT_SECRET: 'cloud-test-jwt-secret-0123456789abcdef',
  ADMIN_RECOVERY_KEY: 'cloud-test-recovery-secret-0123456789abcdef',
};
const project = await buildTestProject(buildEnv);
const routes = ['api/[[path]].js', 'agent/[[path]].js', 'ping.js'];
const load = path => import(pathToFileURL(join(project, path)).href);
const { onRequest } = await load('cloud-functions/' + routes[0]);
const base = 'https://monitor.example.test';

test('an explicit backend overrides discovery, partial and unknown configurations cannot silently fall back to KV', () => {
  assert.equal(monitorBackend({}), 'kv');
  assert.equal(monitorBackend(buildEnv), 'supabase');
  assert.equal(monitorBackend({ MONITOR_BACKEND: 'supabase' }), 'supabase');
  assert.equal(monitorBackend({ ...buildEnv, MONITOR_BACKEND: 'kv' }), 'kv');
  assert.throws(() => monitorBackend({ SUPABASE_URL: env.SUPABASE_URL }), /SUPABASE_SECRET_KEY/);
  assert.throws(() => monitorBackend({ SUPABASE_SECRET_KEY: env.SUPABASE_SECRET_KEY }), /SUPABASE_URL/);
  assert.throws(() => monitorBackend({ MONITOR_BACKEND: 'other' }), /MONITOR_BACKEND/);
});

test('Git and standalone uploads both expose only Cloud routes, without embedded build credentials', async () => {
  for (const dir of ['', 'edgeone-dist']) {
    for (const route of routes) {
      const path = join(dir, 'cloud-functions', route);
      assert.equal(existsSync(join(project, dir, 'edge-functions', route)), false);
      const entry = await load(path);
      const requestPath = route === 'ping.js' ? '/ping' : route.startsWith('agent/') ? '/agent/install.sh' : '/api/version';
      const response = await entry.onRequest({ request: new Request(base + requestPath), env });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('X-Monitor-Backend'), 'supabase');
      if (requestPath === '/ping') assert.equal(await response.text(), 'pong');
      if (requestPath === '/api/version') assert.equal((await response.json()).platform, 'tencent-edgeone');
      for (const value of Object.values(buildEnv)) {
        assert.equal(readFileSync(join(project, path), 'utf8').includes(value), false);
        assert.equal(readFileSync(join(project, 'worker/dist/edgeone-entry.js'), 'utf8').includes(value), false);
      }
    }
  }
});

test('the Linux upgrader is served verbatim without repository overrides or database reads', async t => {
  const { calls } = mockProject(t);
  const entry = await load('cloud-functions/agent/[[path]].js');
  const response = await entry.onRequest({
    request: new Request(base + '/agent/upgrade-linux.sh'),
    env: { ...env, AGENT_REPOSITORY: 'example/custom' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Type'), /^text\/plain/);
  assert.equal(await response.text(), readFileSync(new URL('../../agent/upgrade-linux.sh', import.meta.url), 'utf8'));
  assert.equal(calls.length, 0);
});

test('the Cloud entry rejects missing credentials even when a KV binding exists', async t => {
  const { calls } = mockProject(t);
  const stale = { get: assert.fail, put: assert.fail, delete: assert.fail };
  const response = await onRequest({
    request: new Request(base + '/api/setup/status'),
    env: { ...env, SUPABASE_SECRET_KEY: '', MONITOR_KV: stale },
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match((await response.json()).error, /SUPABASE_SECRET_KEY/);
  assert.equal(calls.length, 0);
});

test('setup, bootstrap and live polling leave an uninitialized Supabase project importable', async t => {
  const { data, calls } = mockProject(t);
  const blank = { ...env, SUPABASE_URL: 'https://blank.example.test' };
  for (const path of ['/api/setup/status', '/api/public/bootstrap', '/api/live?viewer=active']) {
    const response = await onRequest({ request: new Request(base + path), env: blank });
    assert.equal(response.status, 200);
    const result = await response.json();
    if (path.endsWith('status')) assert.ok(result.checks.some(c => c.key === 'supabase' && c.status === 'ok'));
  }
  assert.equal(data.size, 0);
  assert.ok(calls.length && calls.every(c => c.method === 'eo_monitor_get_many'));
});

test('Cloud preserves request bodies, trusted context.clientIp, both login cookies and runtime RPC credentials', async t => {
  const { calls, data } = mockProject(t);
  const runtime = Object.freeze(Object.create(env)); // non-enumerable platform environment
  const user = { username: 'Cloud 管理员', password: 'Cloud-test-pw!2026' };
  const call = (path, body, cookie, csrf) => {
    const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': 'forged', 'EO-Connecting-IP': 'forged' };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    const request = new Request(base + path, {
      headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    });
    Object.defineProperty(request, 'signal', { value: undefined }); // Cloud runtime strips the signal
    return onRequest({ request, env: runtime, clientIp: '192.0.2.60' });
  };
  const health = await call('/api/setup/status');
  assert.equal((await health.json()).ok, true);
  assert.equal(health.headers.get('Cache-Control'), 'no-store');
  const created = await call('/api/admin/recovery', { ...user, recovery_key: env.ADMIN_RECOVERY_KEY });
  assert.equal((await created.json()).mode, 'created');
  const bad = await call('/api/login', { ...user, password: 'not-the-password' });
  assert.equal(bad.status, 401);
  const stored = [...data.values()].join(' ');
  assert.match(stored, /login:ip:192\.0\.2\.60/);
  assert.doesNotMatch(stored, /forged/);

  const login = await call('/api/login', user);
  assert.equal(login.status, 200);
  const cookies = login.headers.getSetCookie();
  // EdgeOne's Node adapter passes this object to http.ServerResponse.writeHead.
  const nodeHeaders = Object.fromEntries(login.headers);
  assert.deepEqual(nodeHeaders['set-cookie'], cookies);
  assert.equal(nodeHeaders['cache-control'], 'no-store');
  assert.ok(cookies.some(value => /^cf_monitor_session=.*; HttpOnly/.test(value) && /; Secure/.test(value)));
  assert.ok(cookies.some(value => /^cf_monitor_csrf=/.test(value)));
  const cookie = nodeHeaders['set-cookie'].map(value => value.split(';')[0]).join('; ');
  const me = await (await call('/api/me', undefined, cookie)).json();
  assert.equal(me.username, user.username);
  assert.equal((await call('/api/logout', {}, cookie)).status, 403);
  const logout = await call('/api/logout', {}, cookie, me.csrf_token);
  assert.equal(logout.status, 200);
  assert.equal(Object.fromEntries(logout.headers)['set-cookie'].length, 3);
  assert.equal((await call('/api/me', undefined, cookie)).status, 401);
  assert.ok(calls.length > 0);
  for (const { url, init } of calls) {
    assert.equal(url.origin, env.SUPABASE_URL);
    assert.equal(init.headers.apikey, env.SUPABASE_SECRET_KEY);
  }
});

test('switching an existing project between KV and Cloud leaves no competing routes', async () => {
  const dir = await buildTestProject({});
  for (const [backend, active, inactive] of [
    ['supabase', 'cloud-functions', 'edge-functions'], ['kv', 'edge-functions', 'cloud-functions'],
  ]) {
    await buildEdgeOneOutput({ project: dir, env: { MONITOR_BACKEND: backend } });
    for (const root of [dir, join(dir, 'edgeone-dist')]) {
      for (const route of routes) {
        assert.equal(existsSync(join(root, active, route)), true);
        assert.equal(existsSync(join(root, inactive, route)), false);
      }
    }
  }
});
