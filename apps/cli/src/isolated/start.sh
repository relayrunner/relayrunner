#!/bin/sh
set -eu
# Docker's resolver for a job's own network sits at 127.0.0.11 behind iptables rules that gVisor's
# network never sees, so in a sandbox the job asks this machine's name servers directly.
if [ -n "${RELAYRUNNER_DNS:-}" ] && grep -q '^nameserver 127\.0\.0\.11' /etc/resolv.conf; then
  { grep -v '^nameserver' /etc/resolv.conf; for ns in $RELAYRUNNER_DNS; do echo "nameserver $ns"; done; } >/tmp/resolv.conf
  cat /tmp/resolv.conf >/etc/resolv.conf
  rm -f /tmp/resolv.conf
fi
drop=""
if [ "${RELAYRUNNER_LOCAL_NETWORK:-}" != 1 ]; then
  drop="--bounding-set -net_admin,-net_raw"
  dns=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ { printf "%s%s", sep, $2; sep = ", " }' /etc/resolv.conf)
  allow_dns=""
  [ -z "$dns" ] || allow_dns="ip daddr { $dns } meta l4proto { tcp, udp } th dport 53 accept"
  # gVisor has no nftables, only iptables' legacy interface, and Docker inside needs it too.
  if nft list ruleset >/dev/null 2>&1; then
    nft -f - <<EOF
table inet relayrunner {
  chain private {
    oifname { "lo", "docker0" } accept
    oifname "br-*" accept
    $allow_dns
    ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } drop
    meta nfproto ipv6 drop
  }
  chain out {
    type filter hook output priority 0; policy accept;
    jump private
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    jump private
  }
}
EOF
  else
    for t in iptables ip6tables; do
      update-alternatives --set $t /usr/sbin/$t-legacy >/dev/null 2>&1 || true
    done
    iptables -N RELAYRUNNER
    for o in lo docker0 br-+; do iptables -A RELAYRUNNER -o "$o" -j ACCEPT; done
    for d in $(echo "$dns" | tr -d ,); do
      for p in udp tcp; do iptables -A RELAYRUNNER -d "$d" -p $p --dport 53 -j ACCEPT; done
    done
    for n in 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
      iptables -A RELAYRUNNER -d "$n" -j DROP
    done
    iptables -A OUTPUT -j RELAYRUNNER
    iptables -A FORWARD -j RELAYRUNNER
    ip6tables -A OUTPUT ! -o lo -j DROP 2>/dev/null || true
    ip6tables -A FORWARD -j DROP 2>/dev/null || true
  fi
fi
# Docker sets kernel network settings under /proc/sys, which starts read-only. A job without
# Docker loses nothing if it can't start, so failures here only reach the Docker log.
dockerd=""
docker_disk=""
if command -v dockerd >/dev/null 2>&1; then
  # Docker's images and build cache from the Mac (src/isolated/cache.rs), on a disk of their own.
  # A new disk is empty and gets formatted here; one that won't mount leaves Docker on the VM's disk.
  disk=/relayrunner/docker.img
  if [ -f "$disk" ]; then
    [ "$(od -An -tx1 -j1080 -N2 "$disk" | tr -d ' \n')" = 53ef ] || mkfs.ext4 -q -F "$disk" || true
    mkdir -p /var/lib/docker
    # Only a job that saves keeps what it does to the disk; others have a copy that's deleted.
    mount -o loop "$disk" /var/lib/docker 2>/dev/null \
      && [ "${RELAYRUNNER_CACHE:-}" = save ] && docker_disk=/var/lib/docker
  fi
  mount -o remount,rw /proc/sys 2>/dev/null || true
  dockerd_flags=""
  case $(uname -r) in *gvisor*)
    # gVisor's overlay needs tmpfs as its upper layer, and Docker can't manage iptables there, so
    # containers reach out through one SNAT rule (gVisor's images/basic/docker/start-dockerd.sh).
    if [ -z "$docker_disk" ]; then
      mkdir -p /var/lib/docker
      mount -t tmpfs -o size="${RELAYRUNNER_DOCKER_TMPFS:-8G}" tmpfs /var/lib/docker
    fi
    dev=$(ip route show default | sed 's/.*\sdev\s\(\S*\)\s.*$/\1/')
    addr=$(ip addr show dev "$dev" | grep -w inet | sed 's/^\s*inet\s\(\S*\)\/.*$/\1/')
    mtu=$(ip -o link show dev "$dev" | sed -n 's/.*mtu \([0-9]*\).*/\1/p')
    echo 1 >/proc/sys/net/ipv4/ip_forward
    ipt=iptables
    ! command -v iptables-legacy >/dev/null || ipt=iptables-legacy
    $ipt -t nat -A POSTROUTING -o "$dev" -j SNAT --to-source "$addr" -p tcp
    $ipt -t nat -A POSTROUTING -o "$dev" -j SNAT --to-source "$addr" -p udp
    dockerd_flags="--iptables=false --ip6tables=false ${mtu:+--mtu=$mtu}"
    ;;
  esac
  # shellcheck disable=SC2086
  dockerd $dockerd_flags >/var/log/dockerd.log 2>&1 &
  dockerd=$!
  tries=0
  until docker info >/dev/null 2>&1 || [ "$tries" -ge 50 ]; do
    tries=$((tries + 1))
    sleep 0.2
  done
  # A full disk would fail the job's builds, so it starts over instead.
  if [ -n "$docker_disk" ] && [ "$(df --output=pcent "$docker_disk" | tail -n 1 | tr -dc 0-9)" -ge 80 ]; then
    docker system prune -af >/dev/null 2>&1 || true
  fi
fi
# A new VM's DNS answers nothing for its first 2 seconds or so, and a lookup sent then waits 5
# seconds to ask again. So the runner starts once a lookup gets through, or after 5 tries.
tries=0
until RES_OPTIONS="timeout:1 attempts:1" getent hosts github.com >/dev/null 2>&1 || [ "$tries" -ge 4 ]; do
  tries=$((tries + 1))
done
# The repo's tool cache from the Mac (src/isolated/cache.rs). A job that can't save to it gets
# it under a layer on the VM's own disk, which goes with the VM.
cache=""
if [ -n "${RELAYRUNNER_CACHE:-}" ] && [ -d /relayrunner/shared ]; then
  cache=/relayrunner/shared
  if [ "$RELAYRUNNER_CACHE" != save ]; then
    cache=/relayrunner/cache
    mkdir -p /relayrunner/layer "$cache"
    # gVisor's overlay needs tmpfs as its upper layer; it holds only what the job changes.
    case $(uname -r) in *gvisor*) mount -t tmpfs tmpfs /relayrunner/layer ;; esac
    mkdir -p /relayrunner/layer/up /relayrunner/layer/work
    mount -t overlay overlay -o lowerdir=/relayrunner/shared,upperdir=/relayrunner/layer/up,workdir=/relayrunner/layer/work "$cache" || cache=""
  fi
fi
if [ -n "$cache" ]; then
  # In the shared folder, files show as owned by whoever looks at them. Under the layer they show
  # as root's, so the runner takes them over there; only their metadata is copied up.
  [ "$cache" = /relayrunner/shared ] || chown -R runner:runner "$cache"
  # Points a tool's cache folder in the runner's home at its folder in the cache.
  link() {
    mkdir -p "$cache/$1"
    chown runner:runner "$cache/$1"
    setpriv --reuid runner --regid runner --init-groups mkdir -p "$(dirname "$2")"
    rm -rf "$2"
    ln -s "$cache/$1" "$2"
    chown -h runner:runner "$2"
  }
  link npm /home/runner/.npm
  link cache /home/runner/.cache
  link pnpm /home/runner/.local/share/pnpm
  link yarn /home/runner/.yarn/berry/cache
  link cargo-registry /home/runner/.cargo/registry
  link cargo-git /home/runner/.cargo/git
  link go-mod /home/runner/go/pkg/mod
  link gradle /home/runner/.gradle/caches
  link m2 /home/runner/.m2/repository
  mkdir -p "$cache/tool"
  chown runner:runner "$cache/tool"
fi
cd /home/runner
# With arguments, runs them in place of the runner, to check the VM by hand.
[ $# -gt 0 ] || set -- ./run.sh
# Stopping the job only signals this VM's first process. RUNNER_MANUALLY_TRAP_SIG has run.sh pass that
# on to the runner, so it can cancel the job on GitHub before the VM goes.
set -- setpriv --reuid runner --regid runner --init-groups $drop \
  env HOME=/home/runner USER=runner LOGNAME=runner RUNNER_MANUALLY_TRAP_SIG=1 ${cache:+RUNNER_TOOL_CACHE=$cache/tool} "$@"
[ -n "$docker_disk" ] || exec "$@"
# Here this script is the first process. A shell starts what it runs in the background with INT
# ignored, so env undoes that.
env --default-signal=INT "$@" <&0 &
job=$!
trap 'kill -INT "$job" 2>/dev/null || true' INT TERM
while :; do
  status=0
  wait "$job" || status=$?
  # A signal ends the wait before the job.
  kill -0 "$job" 2>/dev/null || break
done
# With Docker on the Mac's disk, Docker stops cleanly before the VM goes, so the disk is whole and
# gives back the space of what was deleted. (A VM that's killed instead relies on ext4's journal.)
kill "$dockerd" 2>/dev/null || true
tries=0
while kill -0 "$dockerd" 2>/dev/null && [ "$tries" -lt 75 ]; do
  tries=$((tries + 1))
  sleep 0.2
done
fstrim "$docker_disk" 2>/dev/null || true
umount "$docker_disk" 2>/dev/null || sync
exit "$status"
