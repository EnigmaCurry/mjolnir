# List recipes
default:
    @just --list

# The static musl worker has C dependencies (zstd-sys); zig compiles them,
# for hosts with no <arch>-linux-musl-gcc. `just zig` sets it up.
zig_version := "0.15.2"  # keep in step with scripts/setup-linux-cli-toolchain.sh (CI)
zig_bin := justfile_directory() / "target/mj-ziglang/bin"
musl := arch() + "-linux-musl"

# Install mj, its workers and dictation helper from this checkout into ~/.local/bin.
install *args:
    CC_{{arch()}}_unknown_linux_musl="{{zig_bin}}/{{musl}}-cc" \
    AR_{{arch()}}_unknown_linux_musl="{{zig_bin}}/{{musl}}-ar" \
    CARGO_INSTALL_ROOT="$HOME/.local" scripts/install.sh {{args}}

# Install zig (zig_version) under target/ with musl cc/ar wrappers
zig:
    #!/usr/bin/env bash
    set -euo pipefail
    z="{{zig_bin}}/.."
    python3 -m venv "$z"
    "$z/bin/pip" install -q --disable-pip-version-check 'ziglang=={{zig_version}}'
    # cc-rs adds --target=<rust triple>, which zig rejects; drop it.
    printf '#!/bin/sh\nfor a; do shift; case "$a" in --target=*) ;; *) set -- "$@" "$a";; esac; done\nexec "%s/python-zig" cc -target {{musl}} "$@"\n' "{{zig_bin}}" > "{{zig_bin}}/{{musl}}-cc"
    printf '#!/bin/sh\nexec "%s/python-zig" ar "$@"\n' "{{zig_bin}}" > "{{zig_bin}}/{{musl}}-ar"
    chmod +x "{{zig_bin}}"/{{musl}}-*
