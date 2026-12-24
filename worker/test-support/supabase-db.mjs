import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// Opt in with the path to a local PostgreSQL installation. No shared server,
// DATABASE_URL, Supabase account or API credentials are used by these tests.
const bin = process.env.EO_TEST_PG_BIN;
export const pgAvailable = Boolean(bin);
const migrations = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));

export function createTestDatabase(t) {
  if (!bin) throw new Error('Set EO_TEST_PG_BIN to a directory containing initdb, pg_ctl and psql');
  const root = mkdtempSync(join(tmpdir(), 'eo-pg-'));
  const data = join(root, 'db');
  const log = join(root, 'postgres.log');
  const port = '55476';
  let started = false;

  function run(tool, args, input) {
    const result = spawnSync(join(bin, tool), args, {
      encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C' }, input,
      timeout: 45_000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const details = tool === 'pg_ctl' ? readFileSync(log, 'utf8') : result.stdout;
      throw new Error(tool + ' failed: ' + result.stderr + details);
    }
    return result.stdout.trim();
  }

  t.after(() => {
    if (started) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(root, { recursive: true, force: true });
  });

  run('initdb', ['-D', data, '--no-sync', '--no-locale', '-E', 'UTF8', '-U', 'eo_test',
    '--auth-local=trust', '--auth-host=reject']);
  run('pg_ctl', ['-D', data, '-l', log, '-w', '-o',
    '-F -c listen_addresses= -k . -p ' + port, 'start']);
  started = true;

  function query(sql) {
    return run('psql', ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', data, '-p', port,
      '-U', 'eo_test', '-d', 'postgres'], sql);
  }

  function migrate() {
    for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
      query(readFileSync(join(migrations, name), 'utf8'));
    }
  }

  query('create role anon; create role authenticated; create role service_role bypassrls;');
  migrate();
  return { query, migrate };
}
