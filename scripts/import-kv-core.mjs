#!/usr/bin/env node
// Import only the raw value of EO KV's eo_636f7265 key. Never discover, print,
// or upload other files. The default invocation does not even read credentials.
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsPasswordRehash } from '../worker/src/auth/password.ts';
import { createSupabaseBinding } from '../worker/src/platform/supabase.ts';
import { hashAgentToken, isAgentTokenHash, isAgentTokenShape } from '../worker/src/utils/client.ts';

const limit = 900 * 1024;
const arrays = ['users', 'clients', 'ping_tasks', 'websites', 'offline_notifications',
  'expiry_notifications', 'load_notifications', 'themes'];
const fields = new Set([...arrays, 'schema', '_rev', 'meta_version', 'settings', 'seq']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const identifier = value => text(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const strings = value => Array.isArray(value) && value.every(text);
const natural = value => Number.isSafeInteger(value) && value >= 0;

function check(condition, field) {
  if (!condition) throw new Error('EO KV core 校验失败，请检查 ' + field);
}

async function readCore(path) {
  let raw, core;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > limit + 5) throw new Error();
    raw = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)).trim();
    if (Buffer.byteLength(raw) > limit) throw new Error();
    core = JSON.parse(raw);
  } catch {
    // JSON.parse errors can contain credentials copied from the input.
    throw new Error('无法读取 core 文件，请使用不超过 900 KiB 的 UTF-8 JSON 文件');
  }

  check(object(core) && core.schema === 1 && Object.keys(core).every(key => fields.has(key)) &&
    natural(core.meta_version) && (core._rev === undefined || natural(core._rev)), 'schema / meta_version / _rev');
  check(object(core.settings) && Object.values(core.settings).every(v => typeof v === 'string'), 'settings');
  check(object(core.seq), 'seq');
  for (const key of arrays) check(Array.isArray(core[key]) && core[key].every(object), key);

  const admin = core.users[0];
  check(core.users.length === 1 && identifier(admin.uuid) && text(admin.username) &&
    natural(admin.session_version) && text(admin.passwd) &&
    (/^[a-f0-9]{64}$/i.test(admin.passwd) || !needsPasswordRehash(admin.passwd)), 'users（单个已有管理员）');

  const uuids = new Set();
  const hashes = new Set();
  for (const client of core.clients) {
    check(identifier(client.uuid) && !uuids.has(client.uuid) && typeof client.name === 'string' &&
      typeof client.hidden === 'boolean', 'clients 节点身份');
    const hash = client.token_hash;
    check(text(hash) && hash === hash.trim().toLowerCase() && isAgentTokenHash(hash) &&
      !hashes.has(hash), 'clients.token_hash');
    // A restored client may have only a hash. Never generate a replacement token.
    if (client.token != null && client.token !== '') {
      check(text(client.token) && isAgentTokenShape(client.token) &&
        await hashAgentToken(client.token) === hash, 'clients.token 与 token_hash 是否匹配');
    }
    uuids.add(client.uuid);
    hashes.add(hash);
  }

  for (const [key, seq] of [['ping_tasks', 'ping_task'], ['websites', 'website'], ['load_notifications', 'load_notification']]) {
    const ids = new Set();
    check(natural(core.seq[seq]), 'seq.' + seq);
    for (const row of core[key]) {
      check(natural(row.id) && row.id > 0 && !ids.has(row.id) && typeof row.name === 'string', key);
      if (key === 'websites') check(text(row.url) && strings(row.agent_probe_clients), key);
      else check(strings(row.clients), key);
      ids.add(row.id);
    }
  }
  for (const key of ['offline_notifications', 'expiry_notifications']) {
    check(core[key].every(row => identifier(row.client) && typeof row.enable === 'boolean'), key);
  }
  check(core.themes.every(row => text(row.short) && Array.isArray(row.assets)), 'themes');
  return { raw, count: core.clients.length };
}

export async function importKvCore(argv, env = process.env) {
  const [path, option] = argv;
  if (!path || path.startsWith('-') || argv.length > 2 || (option !== undefined && option !== '--apply')) {
    throw new Error('用法：node scripts/import-kv-core.mjs <本地 core.json> [--apply]');
  }
  const { raw, count } = await readCore(path);
  const summary = '1 个管理员，' + count + ' 个节点';
  if (!option) return '本地校验通过，' + summary + '。未连接数据库，未写入。';
  const binding = createSupabaseBinding(env);
  const inserted = await binding.rpc('eo_monitor_import_core', { p_value: raw });
  if (inserted === false) throw new Error('目标监控库已有数据，已拒绝导入，未覆盖现有数据');
  if (inserted !== true) throw new Error('未收到导入确认，请检查目标库');
  return '已导入 core，' + summary + '。';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await importKvCore(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
