#!/usr/bin/env bash
#
# Build the static Linux worker for another architecture natively on a host of
# that architecture, and install it beside `mj` as `mj-worker-<triple>`.
#
# `scripts/install.sh` builds only this host's architecture. Mjolnir refuses a
# worker from another build, so after every install an SSH or container target
# on the other architecture (an x86-64 VM driven from an arm64 laptop, or the
# reverse) needs its worker rebuilt from the same commit. Cross-compiling it
# here would double the install's build; this builds it on the remote host
# instead, which already has the CPU and the architecture:
#
#   scripts/build-remote-worker.sh [--bin-dir DIR] [--dir PATH] SSH_DEST
#
# It pushes this checkout's HEAD to a Git directory on SSH_DEST (PATH, default
# `.local/src/mjolnir` under the login home; created when missing), builds
# `brokk-mj-worker` there for `<uname -m>-unknown-linux-musl` in release, copies
# the binary back, checks that its build stamp equals the native worker's in
# DIR (default: the directory `mj` is installed in), and installs it there by
# rename. The worker's identity is computed from committed inputs, so the
# worker inputs must have no uncommitted changes.
#
# The remote host needs git, a Rust toolchain with the musl target's standard
# library (rustup: `rustup target add <triple>`; Arch: `pacman -S rust
# rust-musl`), and a musl C compiler (`<arch>-linux-musl-gcc`, or `musl-gcc`
# from the musl package). `scripts/install.sh` runs this for each destination
# in MJ_REMOTE_WORKER_HOSTS (space-separated) after it installs.
set -euo pipefail

usage() {
  sed -n '3,27p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

bin_dir=""
remote_dir=".local/src/mjolnir"
dest=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --bin-dir) [ "$#" -ge 2 ] || usage; bin_dir=$2; shift ;;
    --dir) [ "$#" -ge 2 ] || usage; remote_dir=$2; shift ;;
    -h|--help) usage ;;
    -*) usage ;;
    *) [ -z "$dest" ] || usage; dest=$1 ;;
  esac
  shift
done
[ -n "$dest" ] || usage

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if [ -z "$bin_dir" ]; then
  mj=$(command -v mj) || { echo "mj is not on PATH; pass --bin-dir" >&2; exit 1; }
  bin_dir=$(dirname "$mj")
fi

stamp() {
  # The worker carries "\0MJ-WORKER-BUILD:<version>+<inputs id>\0".
  grep -a -o -E 'MJ-WORKER-BUILD:[0-9][0-9A-Za-z.+-]*\+[0-9a-f]{40}' "$1" 2>/dev/null | head -n 1 || true
}
want=$(stamp "$bin_dir/mj-worker")
[ -n "$want" ] || { echo "no build stamp in $bin_dir/mj-worker; install mj first" >&2; exit 1; }

rev=$(git -C "$repo_root" rev-parse HEAD)
mapfile -t inputs < <(grep -v -E '^\s*(#|$)' "$repo_root/mj-core/worker-build-inputs.txt")
if ! git -C "$repo_root" diff --quiet HEAD -- "${inputs[@]}"; then
  echo "the worker's inputs have uncommitted changes; commit them first, so the remote build is the same code" >&2
  exit 1
fi

arch=$(ssh "$dest" uname -m)
case "$arch" in
  x86_64|amd64) arch=x86_64 ;;
  aarch64|arm64) arch=aarch64 ;;
  *) echo "$dest is $arch; Mjolnir builds Linux workers for x86_64 and aarch64" >&2; exit 1 ;;
esac
triple="$arch-unknown-linux-musl"
env_triple=${triple//-/_}
echo "Building mj-worker-$triple on $dest from $rev" >&2

# The directory is the remote's own; quote it once for its shell.
qdir=$(printf '%q' "$remote_dir")
ssh "$dest" "[ -d $qdir/.git ] || git init -q $qdir"
git -C "$repo_root" push -q -f "$dest:$remote_dir" "$rev:refs/heads/mj-worker-build"
ssh "$dest" "bash -lc 'set -e
  cd $qdir
  git checkout -q --detach $rev
  cc=\$(command -v $arch-linux-musl-gcc || command -v musl-gcc || true)
  [ -n \"\$cc\" ] || { echo \"no musl C compiler ($arch-linux-musl-gcc or musl-gcc) on \$(hostname)\" >&2; exit 1; }
  CC_$env_triple=\$cc AR_$env_triple=ar \\
    cargo build --locked --release -p brokk-mj-worker --bin mj-worker \\
      --target $triple --target-dir target/worker'"

next="$bin_dir/mj-worker-$triple.next"
scp -q "$dest:$remote_dir/target/worker/$triple/release/mj-worker" "$next"
got=$(stamp "$next")
if [ "$got" != "$want" ]; then
  rm -f "$next"
  echo "the worker built on $dest is ${got:-unstamped}, not ${want}; it was not installed" >&2
  exit 1
fi
chmod 755 "$next"
mv -f "$next" "$bin_dir/mj-worker-$triple"
echo "Installed $bin_dir/mj-worker-$triple (${got#MJ-WORKER-BUILD:}), built on $dest" >&2
