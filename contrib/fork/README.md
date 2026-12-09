# Maintaining the fork

EnigmaCurry/mjolnir is BrokkAi/mjolnir plus the fork's own commits. It
follows upstream by **merging** upstream into `master`, never by rebasing:
history is never rewritten and nothing is force-pushed (see `AGENTS.md`), so
clones and running Mjolnir sessions keep working. The fork's "patch" is
always `git diff $(git merge-base master upstream/master) master`;
`fork-sync patch` writes it out.

Remotes: `upstream` is BrokkAi/mjolnir, `origin` is EnigmaCurry/mjolnir.

## `fork-sync`

`contrib/fork/fork-sync STAGE`. Each stage runs on its own, so a person or
an agent can go one step at a time and look between them; `all` runs them in
order and stops at the first that needs attention.

| Stage | Does |
|---|---|
| `status` | where the fork stands: last upstream merged, what is new upstream, push state, whether HEAD passed tests, the installed `mj` |
| `fetch` | fetch `upstream` (with tags) and `origin` |
| `merge [REF]` | merge REF into `master`; default the newest upstream release tag (`v*`), or `upstream/master` for the tip. Runs `guard` after a clean merge |
| `conflicts` | the files still in conflict |
| `continue` | after resolving: refuses while conflicts or markers remain, commits the merge, runs `guard` |
| `abort` | gives up the merge in progress |
| `guard` | checks every fork feature in `guards.tsv` survived |
| `patch [FILE]` | the fork's whole delta against the upstream it last merged (default `.git/fork-sync/fork.patch`) |
| `test [ARGS]` | `cargo fmt --check`, clippy `-D warnings`, `cargo test --locked --no-fail-fast` (builds through `build-in-scope` when present). A full pass is recorded for HEAD; with ARGS it is a partial run (`test -p brokk-mj-core config::`) and is not recorded |
| `push` | pushes `master` to `origin`, only if HEAD passed `test`. If the remote moved it merges `origin/master` and asks for `test` again |
| `install` | `just install`; the other architectures' workers (`scripts/build-remote-worker.sh` on each of `FORK_WORKER_HOSTS`, else `mj-worker-x86` if on PATH); then `mj daemon restart`, which migrates the store (back up `mj.sqlite3` first across a major version) |
| `all [REF]` | fetch, merge, guard, test (skipped if HEAD already passed), push, install |

Exit codes: `0` ok, `1` failed, `3` conflicts to resolve (then `continue`),
`4` HEAD has not passed `test`.

The workspace tests need more memory than a 16 GB desktop has free; run
them on another computer with `FORK_TEST_HOST=exocomp02-mj fork-sync test`
(fmt and clippy stay local, on the pinned toolchain; HEAD is pushed to
`~/.local/src/mjolnir-fork-sync` there and tested detached). Locally they
build with `FORK_TEST_JOBS` (2) jobs in a `FORK_TEST_MEMORY` (7G) scope;
on `FORK_TEST_HOST` they use every core there (exocomp02 has 4 vCPUs and
plenty of memory: it is CPU-bound) unless `FORK_TEST_JOBS` is set.

Tests that fail only because of the computer they run on can be skipped,
and the run still counts: `FORK_TEST_SKIP="name another"` (cargo's `--skip`,
matching substrings). Known on Arch, with upstream's code unchanged
(v3.1.0): `installed_digest_matches_bytes_on_linux_and_darwin` (its stand-in
runs `/usr/bin/shasum`; Arch has `/usr/bin/core_perl/shasum`); without
`node` on the host, `image_install_scripts_check_parses_npm_json_with_node`,
`node_image_branch_uses_compatible_system_node_without_glibc` and
`opencode_mailbox_plugin_retains_before_ack`; with a system `opencode` on
PATH (m2mini), `baked_harnesses_preserve_writable_cache_and_launch_overrides`.
Flaky upstream (v3.1.0 itself passed it 5 of 10 times on exocomp02, the fork
6 of 10): `guardian_actor_cascades_requests_added_after_attachment`.

It refuses to merge, continue, test or install while `scripts/install.sh` is
building in this clone, and refuses to merge into a tree with uncommitted
changes. State lives in `.git/fork-sync/` (never committed).

### A sync, by hand

```bash
contrib/fork/fork-sync fetch
contrib/fork/fork-sync status
contrib/fork/fork-sync merge            # exit 3: resolve, git add, then:
contrib/fork/fork-sync continue
contrib/fork/fork-sync test
contrib/fork/fork-sync push
contrib/fork/fork-sync install
```

Resolving a conflict: keep the fork's behaviour and take upstream's
everything else. `guards.tsv` names what the fork must keep; `fork-sync
patch` (from before the merge) shows what the fork changed in a file.

## `guards.tsv`

The fork's features, one per line, tab-separated: a path, an extended regex
that must match in it, and why. A merge can drop a fork feature without a
conflict (upstream moves the code, the fork's lines go with the old file),
and the binary then refuses a config that uses it. Add a line whenever the
fork gains a feature like that.

## The fork's self-update

Only the fork's published binaries check for updates: the release workflow
(`.github/workflows/release.yml`) builds with `MJOLNIR_ENABLE_SELF_UPDATE=1`,
read at compile time. A local build (`just install`, `cargo build`) has no
update check at all. A published binary offers updates from **this fork's**
GitHub releases (`mj-controller/src/controller/update.rs`), never upstream's,
and treats "no release published" as up to date. To try the checker locally:
`MJOLNIR_ENABLE_SELF_UPDATE=1 just install`.
