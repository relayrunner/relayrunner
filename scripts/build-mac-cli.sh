#!/usr/bin/env bash
# Builds the CLI (apps/cli) for both kinds of Mac, on an Apple silicon Mac, and checks each one:
#
#   scripts/build-mac-cli.sh <out dir>
#
# Leaves relayrunner-darwin-arm64 and relayrunner-darwin-x64 in <out dir>, the names
# scripts/npm-packages.mjs wants. The Release workflow and scripts/mac-cli-builds.mjs both run it.
set -euo pipefail

mkdir -p "$1"
out="$(cd "$1" && pwd)"
cd "$(dirname "$0")/.."

# The binaries go to everyone, so the builder's own compiler settings stay out of them. So does their
# home folder: Rust keeps the path of each dependency's source, for panic messages.
unset CARGO_ENCODED_RUSTFLAGS MACOSX_DEPLOYMENT_TARGET
export RUSTFLAGS="--remap-path-prefix=$HOME=/build"
target_dir=apps/cli/target

# Homebrew's own Rust can't build for Intel, so prefer rustup's, which Homebrew keeps off the PATH.
export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:$PATH"
command -v rustup >/dev/null || {
  echo "This needs rustup: brew install rustup && /opt/homebrew/opt/rustup/bin/rustup default stable" >&2
  exit 1
}
rustc --version
rustup target add aarch64-apple-darwin x86_64-apple-darwin
cargo build --locked --release --manifest-path apps/cli/Cargo.toml --target-dir "$target_dir" \
  --target aarch64-apple-darwin --target x86_64-apple-darwin

check() {
  local binary="$out/relayrunner-$1" target="$2" arch="$3"
  cp "$target_dir/$target/release/relayrunner" "$binary"
  [[ "$(lipo -archs "$binary")" == "$arch" ]] || { echo "$binary isn't built for $arch." >&2; exit 1; }
  if grep -aqF "$HOME/" "$binary"; then
    echo "$binary contains the path of your home folder." >&2
    exit 1
  fi
}
check darwin-arm64 aarch64-apple-darwin arm64
check darwin-x64 x86_64-apple-darwin x86_64

bash scripts/smoke-cli-binary.sh "$out/relayrunner-darwin-arm64"
# The Intel build only runs here with Rosetta.
if [[ -e /Library/Apple/usr/libexec/oah/libRosettaRuntime ]]; then
  bash scripts/smoke-cli-binary.sh "$out/relayrunner-darwin-x64"
else
  echo "Rosetta isn't installed, so the Intel build wasn't run."
fi
