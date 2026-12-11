# List recipes
default:
    @just --list

# Install mj, its Linux workers (x86_64 and aarch64), and dictation helper into ~/.local/bin.
install:
    scripts/install.sh
