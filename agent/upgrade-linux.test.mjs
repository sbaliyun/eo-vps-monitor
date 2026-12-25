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

function fixture(t, manager, scenario) {
  const root = mkdtempSync(join(tmpdir(), 'eo-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = 'opt/cf-vps-monitor/demo';
  const bin = dir + '/cf-vps-monitor-agent';
  const arch = manager === 'systemd' ? 'amd64' : 'arm64';
  const fresh = 'synthetic-' + arch;
  const digest = createHash('sha256').update(fresh).digest('hex');
  const put = (path, text) => writeFileSync(join(root, path), text, { mode: 0o755 });
  const read = path => readFileSync(join(root, path), 'utf8');
  for (const path of ['tools', dir, 'proc/17', 'proc/18', 'run/systemd/system', 'run/openrc']) {
    mkdirSync(join(root, path), { recursive: true, mode: 0o755 });
  }
  put(bin, 'previous');
  put(dir + '/state', 'preserve');
  put('cf-vps-monitor-agent-linux-' + arch, scenario === 'corrupt' ? 'invalid' : fresh);
  put('run/openrc/softlevel', 'default');
  for (const [name, pid] of [[service, 17], [disk, 18]]) {
    put('run/' + name + '.pid', String(pid));
    const target = scenario === 'mismatch' && name === disk ? dir + '/state' : bin;
    symlinkSync(join(root, target), join(root, 'proc', String(pid), 'exe'));
  }

  // No system PATH, network clients or real service managers in the fixture.
  for (const tool of ['awk', 'cat', 'chmod', 'cp', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'sed']) {
    symlinkSync(existsSync('/usr/bin/' + tool) ? '/usr/bin/' + tool : '/bin/' + tool, join(root, 'tools', tool));
  }
  const mock = (tool, body) => put('tools/' + tool, '#!/bin/sh\nset -eu\n' + body + '\n');
  mock('uname', `if [ "$1" = -s ]; then echo Linux; else echo ${arch}; fi`);
  mock('id', 'echo 0');
  mock('sleep', ':');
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
    .replaceAll(/\/(opt|run|proc)\b/g, './$1')
    .replace(new RegExp('arch=' + arch + '; expected=[a-f0-9]{64}'), 'arch=' + arch + '; expected=' + digest);
  assert.match(script, /^PATH="\$PWD\/tools"$/m);
  assert.match(script, /^root=\.\/opt\/cf-vps-monitor$/m);
  put('upgrade-linux.sh', script);
  const run = (...args) => spawnSync('/bin/sh', ['upgrade-linux.sh', ...args], {
    cwd: root, env: { PATH: join(root, 'tools'), HOME: root }, encoding: 'utf8', timeout: 15000,
  });
  return { root, dir, bin, fresh, read, run };
}

for (const manager of ['systemd', 'openrc']) {
  for (const scenario of ['upgrade', 'check', 'mismatch', 'corrupt', 'rollback']) {
    test(`Linux upgrade: ${manager} ${scenario}`, { skip: !supported }, t => {
      const { root, dir, bin, fresh, read, run } = fixture(t, manager, scenario);
      const result = scenario === 'check' ? run('--check', 'demo') : run();
      const errors = { mismatch: /Disk collector does not match/, corrupt: /SHA256 mismatch/, rollback: /Rollback verified/ };
      assert.equal(result.status, errors[scenario] ? 1 : 0, result.stdout + result.stderr);
      if (errors[scenario]) assert.match(result.stderr, errors[scenario]);
      assert.equal(read(bin), scenario === 'upgrade' ? fresh : 'previous');
      assert.equal(read(dir + '/state'), 'preserve');
      const files = readdirSync(join(root, dir));
      assert.ok(!files.includes('.upgrade-lock'));
      const backups = files.filter(name => name.includes('.before-'));
      if (scenario === 'upgrade' || scenario === 'rollback') {
        assert.equal(backups.length, 1);
        assert.equal(read(dir + '/' + backups[0]), 'previous');
        if (scenario === 'upgrade') assert.match(run().stdout, /Already up to date/);
        const events = version => `${service} ${version}\n${disk} ${version}\n`;
        assert.equal(read('events'), events(fresh) + (scenario === 'rollback' ? events('previous') : ''));
      } else {
        assert.equal(backups.length, 0);
        assert.ok(!existsSync(join(root, 'events')));
      }
    });
  }
}
