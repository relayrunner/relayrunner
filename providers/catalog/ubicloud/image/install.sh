#!/usr/bin/env bash
# Installs what a Ubicloud VM needs to run jobs, on plain Ubuntu 24.04 as root: GitHub's runner,
# Docker, and the tools of GitHub's own ubuntu-24.04 image that jobs use without setting them up
# (https://github.com/actions/runner-images/blob/main/images/ubuntu/toolsets/toolset-2404.json).
# Left out for size: Android, .NET, PHP, Swift, Haskell, browsers other than Chrome, cloud CLIs other
# than AWS's. Actions like setup-dotnet still install theirs. build.ts runs this on the VM it captures.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
RUNNER_HOME=/home/runner/actions-runner
TOOLS=/opt/hostedtoolcache
fetch() { curl -fsSL --retry 5 --retry-all-errors "$@"; }
# The tag of a GitHub repo's latest release, from github.com's redirect.
latest() { fetch -o /dev/null -w '%{url_effective}' "https://github.com/$1/releases/latest" | sed 's|.*/||'; }

# Ubuntu's own updates would hold apt's lock while a job wants it. The image is rebuilt weekly instead.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service || true
# The mirror GitHub's own runners use, then Ubuntu's, as the adapter's init script sets on every VM.
printf '%s\tpriority:%d\n' http://azure.archive.ubuntu.com/ubuntu/ 1 http://archive.ubuntu.com/ubuntu/ 2 >/etc/apt/mirrors.txt
sed -i 's|^URIs:.*|URIs: mirror+file:/etc/apt/mirrors.txt|' /etc/apt/sources.list.d/ubuntu.sources
apt-get -yqo DPkg::Lock::Timeout=300 update
apt-get -yq install ca-certificates curl gnupg

# One apt source per vendor: name, key, then the line after the signing options.
install -dm 755 /etc/apt/keyrings
source_list() {
  fetch "$2" | gpg --dearmor --yes -o "/etc/apt/keyrings/$1.gpg"
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/$1.gpg] $3" >"/etc/apt/sources.list.d/$1.list"
}
source_list docker https://download.docker.com/linux/ubuntu/gpg "https://download.docker.com/linux/ubuntu noble stable"
fetch https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/gh.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/gh.gpg] https://cli.github.com/packages stable main" >/etc/apt/sources.list.d/gh.list
# Chrome's package keeps its own source under this name.
source_list google-chrome https://dl.google.com/linux/linux_signing_key.pub "https://dl.google.com/linux/chrome/deb/ stable main"
apt-get -yq update
apt-get -yq upgrade
apt-get -yq install --no-install-recommends \
  docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  gh git git-lfs google-chrome-stable \
  acl aria2 autoconf automake binutils bison brotli bzip2 cmake dbus dnsutils dpkg-dev fakeroot file \
  findutils flex fonts-noto-color-emoji ftp g++ gcc gfortran gnupg2 iproute2 iputils-ping jq \
  libicu-dev libnss3-tools libsqlite3-dev libssl-dev libtool libyaml-dev locales lz4 m4 make mediainfo \
  net-tools netcat-openbsd ninja-build openssh-client p7zip-full parallel patchelf pigz pkg-config \
  python-is-python3 python3-dev python3-pip python3-venv pipx rpm rsync ruby-full shellcheck sqlite3 \
  sshpass sudo swig tar telnet texinfo time tk tree tzdata unzip wget xvfb xz-utils zip zstd zsync \
  clang-18 clang-format-18 clang-tidy-18 lld-18 llvm-18 \
  maven openjdk-17-jdk-headless mysql-client postgresql-client
for tool in clang clang++ clang-format clang-tidy; do ln -sf "/usr/bin/$tool-18" "/usr/local/bin/$tool"; done

# Node: the two current LTS lines in the tool cache, where setup-node looks first, and the older one
# on the PATH.
manifest=$(fetch https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json)
for major in 24 22; do
  read -r version url < <(jq -r --arg m "$major." '
    [.[] | select(.stable and (.version | startswith($m)))][0]
    | "\(.version) \(.files[] | select(.platform == "linux" and .arch == "x64").download_url)"' <<<"$manifest")
  dir=$TOOLS/node/$version/x64
  mkdir -p "$dir"
  fetch "$url" | tar xz --strip-components 1 -C "$dir"
  touch "$dir.complete"
done
for bin in node npm npx corepack; do ln -sf "$dir/bin/$bin" "/usr/local/bin/$bin"; done
npm install --global --prefix /usr/local yarn pnpm

fetch "https://github.com/mikefarah/yq/releases/latest/download/yq_linux_amd64" -o /usr/local/bin/yq
chmod 755 /usr/local/bin/yq
work=$(mktemp -d)
fetch https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o "$work/aws.zip"
unzip -q "$work/aws.zip" -d "$work"
"$work/aws/install" --update
rm -rf "$work"

id runner >/dev/null 2>&1 || useradd --create-home --shell /bin/bash runner
usermod -aG docker runner
fetch https://sh.rustup.rs -o /tmp/rustup.sh
sudo -Hu runner sh /tmp/rustup.sh -y --profile minimal --component clippy,rustfmt
rm /tmp/rustup.sh

runner=$(latest actions/runner)
mkdir -p "$RUNNER_HOME"
fetch "https://github.com/actions/runner/releases/download/$runner/actions-runner-linux-x64-${runner#v}.tar.gz" | tar xz -C "$RUNNER_HOME"
"$RUNNER_HOME/bin/installdependencies.sh"
# The runner loads this file when it starts, and jobs get what it holds.
java=/usr/lib/jvm/java-17-openjdk-amd64
cat >"$RUNNER_HOME/.env" <<ENV
PATH=/home/runner/.local/bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin
LANG=C.UTF-8
ImageOS=ubuntu24
AGENT_TOOLSDIRECTORY=$TOOLS
JAVA_HOME=$java
JAVA_HOME_17_X64=$java
CHROME_BIN=/usr/bin/google-chrome
ENV
chown -R runner: "$RUNNER_HOME" "$TOOLS"

apt-get clean
