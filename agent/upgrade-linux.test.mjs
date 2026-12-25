import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('upgrade-linux.sh', import.meta.url), 'utf8');
const service = 'cf-vps-monitor-agent-demo';
const disk = service + '-disk-usage';
const supported = ['linux', 'darwin'].includes(process.platform);
const releases = 'https://github.com/sbaliyun/eo-vps-monitor/releases';

function fixture(t, manager, scenario) {
  const root = mkdtempSync(join(tmpdir(), 'eo-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = 'opt/cf-vps-monitor/demo';
  const bin = dir + '/cf-vps-monitor-agent';
  const arch = manager === 'systemd' ? 'amd64' : 'arm64';
  const asset = 'cf-vps-monitor-agent-linux-' + arch;
  const version = manager === 'systemd' ? 'v3.4.5' : 'v4.0.1+build.2';
  const base = releases + '/download/' + encodeURIComponent(version);
  const fresh = 'synthetic-' + arch;
  const digest = createHash('sha256').update(fresh).digest('hex');
  const put = (path, text) => writeFileSync(join(root, path), text, { mode: 0o755 });
  const read = path => readFileSync(join(root, path), 'utf8');
  for (const path of ['tools', dir, 'proc/17', 'proc/18', 'run/systemd/system', 'run/openrc']) {
    mkdirSync(join(root, path), { recursive: true, mode: 0o755 });
  }
  put(bin, 'previous');
  put(dir + '/state', 'preserve');
  put(dir + '/config', 'TOKEN=synthetic-do-not-print');
  put(asset, 'stale file next to the script');
  put('binary', scenario === 'corrupt' ? 'invalid' : fresh);
  put('headers', manager === 'systemd'
    ? `HTTP/2 302\r\nlocation: ${releases}/tag/${version}\r\n\r\n`
    : `  HTTP/1.1 302 Found\n  Location: ${releases}/tag/${encodeURIComponent(version)} [following]\n  HTTP/1.1 200 OK\n`);
  put('manifest', `${'a'.repeat(64)}  ${asset}.bak\n${digest}  ${asset}\n`);
  put('run/openrc/softlevel', 'default');
  for (const [name, pid] of [[service, 17], [disk, 18]]) {
    put('run/' + name + '.pid', String(pid));
    const target = scenario === 'mismatch' && name === disk ? dir + '/state' : bin;
    symlinkSync(join(root, target), join(root, 'proc', String(pid), 'exe'));
  }

  // No system PATH, network clients or real service managers in the fixture.
  for (const tool of ['awk', 'cat', 'chmod', 'cp', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'sed']) {
    symlinkSync(existsSync('/usr/bin/' + tool) ? '/usr/bin/' + tool : '/bin/' + tool, join(root, 'tools', tool));
  }
  const mock = (tool, body) => put('tools/' + tool, '#!/bin/sh\nset -eu\n' + body + '\n');
  mock('uname', `if [ "$1" = -s ]; then echo Linux; else echo ${arch}; fi`);
  mock('id', 'echo 0');
  mock('sleep', ':');
  mock(manager === 'systemd' ? 'curl' : 'wget', `
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -o|-O) shift; dest=$1 ;;
        https://*) url=$1 ;;
      esac
      shift
    done
    echo "$url" >> requests
    case "$url" in
      '${releases}/latest') ${manager === 'systemd' ? 'cat headers' : 'cat headers >&2'} ;;
      '${base}/SHA256SUMS') [ "$dest" = - ]; cat manifest ;;
      '${base}/${asset}') cat binary > "$dest" ;;
      *) exit 90 ;;
    esac
    [ ! -f fail-url ] || [ "$url" != "$(cat fail-url)" ]`);
  mock('sha256sum', process.platform === 'darwin' ? '/usr/bin/shasum -a 256' : '/usr/bin/sha256sum');
  mock('stat', `case "$2" in
    %u) echo 0 ;;
    %a) echo 755 ;;
    %h) echo 1 ;;
    %d:%i) /usr/bin/stat ${process.platform === 'darwin' ? '-Lf' : '-Lc'} '%d:%i' "$3" ;;
    *) exit 90 ;;
  esac`);
  if (scenario === 'rollback') put('fail-once', '');
  const fakeService = `
    [ -f "run/$svc.pid" ] || exit 3
    case "$op" in
      is-active|status) exit 0 ;;
      show) echo "MainPID=$(cat "run/$svc.pid")" ;;
      restart)
        echo "$svc $(cat ${bin})" >> events
        if [ "$svc" = "${disk}" ] && [ -f fail-once ]; then rm fail-once; exit 1; fi ;;
      *) exit 91 ;;
    esac`;
  if (manager === 'systemd') mock('systemctl', 'op=$1; for arg do svc=${arg%.service}; done\n' + fakeService);
  else mock('rc-service', 'op=$2; svc=$1\n' + fakeService);

  const script = source.replace(/^PATH=.*$/m, 'PATH="$PWD/tools"')
    .replaceAll(/\/(opt|run|proc)\b/g, './$1');
  assert.match(script, /^PATH="\$PWD\/tools"$/m);
  assert.match(script, /^root=\.\/opt\/cf-vps-monitor$/m);
  put('upgrade-linux.sh', script);
  const run = (...args) => spawnSync('/bin/sh', ['upgrade-linux.sh', ...args], {
    cwd: root, env: { PATH: join(root, 'tools'), HOME: root }, encoding: 'utf8', timeout: 15000,
  });
  return { root, dir, bin, fresh, read, run, put, asset, version, base };
}

for (const manager of ['systemd', 'openrc']) {
  for (const scenario of ['upgrade', 'check', 'mismatch', 'corrupt', 'rollback']) {
    test(`Linux upgrade: ${manager} ${scenario}`, { skip: !supported }, t => {
      const { root, dir, bin, fresh, read, run, asset, version, base } = fixture(t, manager, scenario);
      const result = scenario === 'check' ? run('--check', 'demo') : run();
      const errors = { mismatch: /Disk collector does not match/, corrupt: /SHA256 mismatch/, rollback: /Rollback verified/ };
      assert.equal(result.status, errors[scenario] ? 1 : 0, result.stdout + result.stderr);
      if (errors[scenario]) assert.match(result.stderr, errors[scenario]);
      assert.equal(read(bin), scenario === 'upgrade' ? fresh : 'previous');
      assert.equal(read(dir + '/state'), 'preserve');
      assert.equal(read(dir + '/config'), 'TOKEN=synthetic-do-not-print');
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic-do-not-print/);
      const metadata = [releases + '/latest', base + '/SHA256SUMS'];
      if (scenario === 'mismatch') {
        assert.ok(!existsSync(join(root, 'requests')));
      } else {
        assert.ok(result.stdout.includes('target ' + version));
        assert.deepEqual(read('requests').trim().split('\n'), scenario === 'check' ? metadata : [...metadata, base + '/' + asset]);
      }
      const files = readdirSync(join(root, dir));
      assert.ok(!files.includes('.upgrade-lock'));
      const backups = files.filter(name => name.includes('.before-'));
      if (scenario === 'upgrade' || scenario === 'rollback') {
        assert.equal(backups.length, 1);
        assert.equal(read(dir + '/' + backups[0]), 'previous');
        if (scenario === 'upgrade') {
          assert.match(run().stdout, /Already up to date/);
          assert.deepEqual(read('requests').trim().split('\n'), [...metadata, base + '/' + asset, ...metadata]);
        }
        const events = version => `${service} ${version}\n${disk} ${version}\n`;
        assert.equal(read('events'), events(fresh) + (scenario === 'rollback' ? events('previous') : ''));
      } else {
        assert.equal(backups.length, 0);
        assert.ok(!existsSync(join(root, 'events')));
      }
    });
  }
}

for (const [scenario, problem] of [
  ['no redirect', /Missing latest release redirect/],
  ['foreign repository', /Unexpected redirect/],
  ['pre-release', /non-stable release/],
  ['unsafe tag', /non-stable release/],
  ['wrong asset', /Missing, duplicate or invalid SHA256/],
  ['duplicate', /Missing, duplicate or invalid SHA256/],
  ['malformed', /Missing, duplicate or invalid SHA256/],
  ['latest request failed', /Cannot resolve/],
  ['manifest request failed', /Cannot download SHA256SUMS/],
  ['binary request failed', /Cannot download Agent/],
]) {
  test(`Linux upgrade: reject ${scenario} before replacing or restarting`, { skip: !supported }, t => {
    const { root, dir, bin, run, put, read, base, asset } = fixture(t, 'systemd', scenario);
    switch (scenario) {
      case 'no redirect': put('headers', 'HTTP/2 200\r\n'); break;
      case 'foreign repository': put('headers', 'Location: https://github.com/other/repo/releases/tag/v3.4.5'); break;
      case 'pre-release': put('headers', `Location: ${releases}/tag/v3.4.5-rc.1`); break;
      case 'unsafe tag': put('headers', `Location: ${releases}/tag/v3.4.5/../../other`); break;
      case 'wrong asset': put('manifest', `${'a'.repeat(64)}  ${asset}.bak\n`); break;
      case 'duplicate': put('manifest', read('manifest').repeat(2)); break;
      case 'malformed': put('manifest', `${'z'.repeat(64)}  ${asset}\n`); break;
      case 'latest request failed': put('fail-url', releases + '/latest'); break;
      case 'manifest request failed': put('fail-url', base + '/SHA256SUMS'); break;
      case 'binary request failed': put('fail-url', base + '/' + asset); break;
    }
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, problem);
    assert.deepEqual(readdirSync(join(root, dir)).sort(), ['cf-vps-monitor-agent', 'config', 'state']);
    assert.equal(read(bin), 'previous');
    assert.equal(read(dir + '/config'), 'TOKEN=synthetic-do-not-print');
    assert.ok(!existsSync(join(root, 'events')));
  });
}
