#!/bin/sh
# EO VPS Monitor, Linux only. Run as root: sh upgrade-linux.sh [--check] [instance-id]
# Only the binary changes. Never source, copy, print or rewrite the Agent's credentials.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
check=0
if [ "${1-}" = --check ]; then check=1; shift; fi
[ "$#" -le 1 ] || fail 'Usage: sh upgrade-linux.sh [--check] [instance-id]'
[ "$(uname -s)" = Linux ] && [ "$(id -u)" = 0 ] || fail 'Run as root on Linux.'
case "$(uname -m)" in
  x86_64|amd64) arch=amd64; expected=eee72cd025e32af339db9acff072465e977475b4669464a9066a43dca23ba7ee ;;
  aarch64|arm64) arch=arm64; expected=b111faffde8d07f653b90e2f9421916bd55b218fcee9ca2fc577632d7c8bfffe ;;
  *) fail 'Unsupported Linux architecture.' ;;
esac
release=dev-faf1b4c
asset=cf-vps-monitor-agent-linux-$arch
url=https://github.com/sbaliyun/eo-vps-monitor/releases/download/$release/$asset
root=/opt/cf-vps-monitor
if [ "$#" -eq 0 ]; then
  set -- "$root"/*/cf-vps-monitor-agent
  [ "$#" = 1 ] && [ -f "$1" ] || fail 'Expected one default installation. Supply an explicit instance ID if there are several.'
  dir=${1%/*}
  instance=${dir##*/}
else
  instance=$1
fi
case "$instance" in ''|.|..|-*|*[!a-zA-Z0-9_.-]*) fail 'Unsafe instance ID.' ;; esac
dir=$root/$instance
bin=$dir/cf-vps-monitor-agent
svc=cf-vps-monitor-agent-$instance
disk=$svc-disk-usage
[ -f "$bin" ] && [ -x "$bin" ] || fail "Missing executable: $bin"
# Do not replace a file which a regular user can redirect.
for path in /opt "$root" "$dir" "$bin"; do
  [ ! -L "$path" ] && [ "$(stat -c %u "$path")" = 0 ] || fail "Unsafe path: $path"
  mode=$(stat -c %a "$path")
  [ "$((0$mode & 0022))" = 0 ] || fail "Writable by group or others: $path"
done
[ "$(stat -c %h "$bin")" = 1 ] || fail 'Refusing a hard-linked executable.'
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null; then
  active() { systemctl is-active --quiet "$1.service"; }
  restart() { systemctl restart "$1.service"; }
  getpid() { systemctl show -p MainPID "$1.service" | sed -n 's/^MainPID=//p'; }
elif [ -f /run/openrc/softlevel ] && command -v rc-service >/dev/null; then
  active() { rc-service "$1" status >/dev/null 2>&1; }
  restart() { rc-service "$1" restart; }
  getpid() { cat "/run/$1.pid"; }
else
  fail 'No running systemd/OpenRC detected. Custom and user-mode installations are not changed.'
fi
# Check the running process against the exact binary inode, including after restart.
running() (
  active "$1" || exit 1
  pid=$(getpid "$1") || exit 1
  case "$pid" in ''|0|*[!0-9]*) exit 1 ;; esac
  inode=$(stat -Lc '%d:%i' "/proc/$pid/exe") || exit 1
  [ "$inode" = "$(stat -Lc '%d:%i' "$bin")" ]
)
running "$svc" || fail "Not running from the expected path: $svc"
with_disk=0
if active "$disk"; then
  running "$disk" || fail "Disk collector does not match: $disk"
  with_disk=1
fi
printf 'Service %s, Linux %s, disk collector %s, target %s\n' "$svc" "$arch" "$with_disk" "$release"
hash() { sha256sum < "$1" | awk '{ print $1 }'; }
old=$(hash "$bin")
[ "${#old}" = 64 ] || fail 'Failed to hash the installed executable.'
if [ "$old" = "$expected" ]; then echo 'Already up to date.'; exit 0; fi
[ "$check" = 0 ] || { echo 'Check passed. No changes.'; exit 0; }

restart_all() {
  rc=0
  restart "$svc" || rc=1
  if [ "$with_disk" = 1 ]; then restart "$disk" || rc=1; fi
  sleep 6
  running "$svc" || rc=1
  if [ "$with_disk" = 1 ]; then running "$disk" || rc=1; fi
  return "$rc"
}
stage=$dir/.upgrade-lock
rollback=0
cleanup() {
  status=$?
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if [ "$rollback" = 1 ]; then
    echo 'Upgrade interrupted or service check failed. Restoring previous executable.' >&2
    if cp -p "$backup" "$stage/restore" && [ "$(hash "$stage/restore")" = "$old" ] &&
       mv -f "$stage/restore" "$bin" && restart_all; then
      echo 'Rollback verified.' >&2
    else
      echo "Rollback not verified. Check $svc immediately. Backup: $backup" >&2
    fi
    status=1
  fi
  rm -f "$stage/new" "$stage/restore"
  rmdir "$stage"
  exit "$status"
}
mkdir "$stage" || fail "Another upgrade or stale lock: $stage"
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
local_file=$(dirname "$0")/$asset
if [ -f "$local_file" ]; then
  cat "$local_file" > "$stage/new"
elif command -v curl >/dev/null; then
  curl -q -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 --retry 2 -o "$stage/new" "$url"
else
  wget -T 60 -O "$stage/new" "$url"
fi
[ "$(hash "$stage/new")" = "$expected" ] || fail 'SHA256 mismatch. Original unchanged.'
chmod 0755 "$stage/new"
running "$svc" && [ "$(hash "$bin")" = "$old" ] || fail 'Agent changed while preparing update.'
backup=$(mktemp "$dir/cf-vps-monitor-agent.before-$release.XXXXXX")
cp -p "$bin" "$backup"
[ "$(hash "$backup")" = "$old" ] || fail 'Backup verification failed.'
printf 'Backup: %s\n' "$backup"
rollback=1
mv -f "$stage/new" "$bin"
restart_all || fail 'Service restart or verification failed.'
rollback=0
echo "Running $release. Verify a new heartbeat and inline policy in the panel."
