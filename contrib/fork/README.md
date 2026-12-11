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
| `test [ARGS]` | `gofmt` check, `go vet` (Linux/macOS/Windows), `sumcheck`, `golangci-lint` (when installed), `voice-worker` vet & test, script tests, and `go/scripts/go-dev test -count=1 ./...` (builds through `build-in-scope` when present). A full pass is recorded for HEAD; with ARGS it is a partial run (`test ./internal/core -run TestGitCredentials`) and is not recorded |
| `push` | pushes `master` to `origin`, only if HEAD passed `test`. If the remote moved it merges `origin/master` and asks for `test` again |
| `install` | `scripts/install.sh` (installs `mj`, `mj-worker`, `mj-voice-worker`, and both static `x86_64` and `aarch64` Linux musl workers into `~/.local/bin`); then `mj daemon restart`, which migrates the store (back up `mj.sqlite3` first across a major version) |
| `all [REF]` | fetch, merge, guard, test (skipped if HEAD already passed), push, install |

Exit codes: `0` ok, `1` failed, `3` conflicts to resolve (then `continue`),
`4` HEAD has not passed `test`.

The full Go test suite is heavy for a 16 GB desktop sharing a live display; run
it on another computer with `FORK_TEST_HOST=exocomp02-mj fork-sync test`
(`gofmt` runs locally; HEAD is pushed to `~/.local/src/mjolnir-fork-sync` there
and tested detached). Locally it caps package concurrency with `FORK_TEST_JOBS`
(default `2`) in a `FORK_TEST_MEMORY` (`7G`) scope; on `FORK_TEST_HOST` it uses
Go's default parallelism unless `FORK_TEST_JOBS` is set.

Tests that fail only because of the computer they run on can be skipped,
and the run still counts: `FORK_TEST_SKIP="name another"` (joined into Go's
`go test -skip` regex). Known on Arch Linux, with upstream's code unchanged
(`v3.3.0`): `TestInstalledDigestMatchesBytesOnLinuxAndDarwinWithQuotedPaths`
when `/usr/bin/core_perl` is not on `PATH` (its stand-in invokes `shasum`,
which Arch installs at `/usr/bin/core_perl/shasum`).

It refuses to merge, continue, test or install while `scripts/install.sh` is
building in this clone, and refuses to merge into a tree with uncommitted
changes. State lives in `.git/fork-sync/` (never committed).

### A sync, by hand

```bash
contrib/fork/fork-sync fetch
contrib/fork/fork-sync status
contrib/fork/fork-sync merge            # exit 3: resolve, git add, then:
contrib/fork/fork-sync continue
FORK_TEST_HOST=exocomp02-mj contrib/fork/fork-sync test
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
(`.github/workflows/release.yml`) sets `MJOLNIR_ENABLE_SELF_UPDATE="1"`, which
`go/scripts/build.sh` injects via `-ldflags -X` into
`github.com/BrokkAi/mjolnir/go/internal/controller.selfUpdateEnabled`. A local
build (`scripts/install.sh`, `just install`, `go/scripts/build.sh`) leaves it
empty and has no update check at all. A published binary offers updates from
**this fork's** GitHub releases (`go/internal/controller/controller_update.go`),
never upstream's, and treats HTTP 404 ("no release published") as up to date.
To try the checker locally: `MJOLNIR_ENABLE_SELF_UPDATE=1 scripts/install.sh`.

## GitHub Actions workflows

All 13 upstream workflows under `.github/workflows/` lack repository guards
(`github.repository == 'BrokkAi/mjolnir'`). Keep GitHub Actions **disabled**
in repository settings on `EnigmaCurry/mjolnir` (or add repository guards and
disable cron schedules first): in particular, `nightly.yml` runs on a daily
cron and automatically bumps the version, pushes a tag, and dispatches
`release.yml`, while `publish-daemon-image.yml`, `publish-session-base-image.yml`,
and `docs.yml` push container images or deploy GitHub Pages on push/schedule.
