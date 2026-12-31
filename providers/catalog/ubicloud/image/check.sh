#!/usr/bin/env bash
# Fails when a tool jobs expect is missing or broken. Run as the runner user, on the VM install.sh
# ran on and again on a VM started from the image.
set -euo pipefail
# What a job on the runner would have.
set -a
. /home/runner/actions-runner/.env
set +a
failed=0
check() {
  local said
  said=$("$@" 2>&1) || { echo "broken: $*: $said" >&2; failed=1; }
}
for tool in make unzip zip wget rsync tar zstd autoconf bison sshpass 7z xvfb-run dig; do
  check command -v "$tool"
done
for tool in gcc g++ clang cmake ninja git git-lfs gh jq yq node npm yarn pnpm python python3 pip pipx \
  ruby gem java mvn cargo rustc psql mysql sqlite3 shellcheck aws google-chrome docker; do
  if [ "$tool" = java ]; then check java -version; else check "$tool" --version; fi
done
check cargo clippy --version
check docker buildx version
check docker compose version
check docker run --rm hello-world
check sudo -n true
check /home/runner/actions-runner/bin/Runner.Listener --version
df -h --output=size,used,avail / >&2
exit "$failed"
