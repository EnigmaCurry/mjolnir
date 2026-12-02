# Give sessions credentials for self-hosted Git forges

This ExecPlan is a living document. The sections `Progress`, `Surprises & Discoveries`, `Decision Log`, and `Outcomes & Retrospective` must be kept up to date as work proceeds. It is maintained in accordance with `.agents/PLANS.md` at the repository root.

## Purpose / Big Picture

Today a Mjolnir session that runs in a container (Podman or Docker, local or over SSH) can clone a private repository and push its branches only when the repository is on GitHub, because GitHub is the one Git host Mjolnir hands credentials to. A person who keeps projects on their own Git forge (a self-hosted Git server with a web interface and access tokens, such as Forgejo or Gitea) gets this failure when they create a container session for a private repository there:

    worker bootstrap failed: clone project failed with status 128: Cloning into '/workspace/<id>/project'...
    fatal: could not read Username for 'http://192.0.2.10:3000': No such device or address

After this change, the person adds one entry to Mjolnir's `config.toml`:

    [[git.credentials]]
    url = "http://192.0.2.10:3000/"
    token_path = "~/.config/forgejo/session-token"

and then a container session on a private repository at that forge is created, clones, and can `git push` a branch back to the forge, exactly as a session on a private GitHub repository can. A session created with `--no-github-credentials` (the "credential-free" choice) does not receive these credentials either: it can still be created (its first clone is authenticated), but inside it Git has no forge token.

To see it working: create a private repository on the forge, run `mj new --target podman --project-directory <checkout of it> "Create a branch named hello, commit a file to it, and push it to origin."`, and observe the branch `hello` on the forge.

## Progress

- [x] (2026-12-02 21:40Z) Research: traced how the GitHub token reaches a container session's first clone and its worker; confirmed Forgejo ignores the username sent with a token; confirmed Podman containers on the development host reach the forge at the host's WireGuard address.
- [x] (2026-12-02 22:30Z) Milestone 1: configuration `[[git.credentials]]`, URL matching, token reading, and the credential-helper text, in `mj-core`. The Git configuration renderer moved from `mj-worker/src/worker_runtime/unix/git_env.rs` to `mj-core/src/git_config_file.rs` so the controller and the worker share it. Tests: `token_credential_is_offered_only_to_urls_its_entry_covers`, `git_answers_forge_credentials_from_the_session_file_and_clone_config` (real `git credential fill`), `git_credentials_load_from_toml_and_survive_a_save`.
- [x] (2026-12-02 23:10Z) Milestone 2: the first clone uses a matching forge token. `clone_commands` takes `CloneCredentials { github_token, git }`; `ProvisionOptions` gained `git_credentials`; the controller reads the tokens in provisioning's `preparation` step (so a bad token file fails under the provisioning failure handling) and in resume repair. Test: `checkout_authentication_uses_real_git_without_persisting_the_token` extended (forge token on stdin only for a covered repository, never in argv; another forge's entry gives nothing).
- [x] (2026-12-02 23:50Z) Milestone 3: the running session's Git uses the forge token. `install_session_git_credentials` and `install_configured_session_git_credentials` in `mj-worker-staging/src/worker_binary/session_token.rs`, called from `start_worker` (`process.rs`) and the recovery restart (`mj-session-runtime/src/session_manager/recovery.rs`); the worker includes `<worker root>/git-credentials/config` (`SESSION_GIT_CREDENTIALS_DIRECTORY` in `mj-core/src/worker_launch.rs`). Tests: `session_git_reads_forge_credentials_only_when_credentialed` (mj-worker, real Git), `session_git_credentials_install_replaces_and_removes_token_files` (mj-session-runtime, the real install script).
- [x] (2026-12-03 00:20Z) Milestone 4: `mj migrate` relocates forge token paths (`preflight.rs` checks them, `rewrite.rs` relocates them; `staged_config_rewrites_profile_homes_and_ec2_paths_with_native_daemon` extended). Documentation: "Credentials for other Git forges" in `docs/src/content/docs/workspaces-bundles.md`, a pointer from `containers.md`, and `contrib/forgejo/` (how-to and Quadlet unit).
- [x] (2026-12-03 00:50Z) Milestone 5: end to end in the isolated instance `forgetest` (daemon build 4fd0fcd5) against a real Forgejo 17.0.2 on the development host. A Podman session on a private repository cloned it, created branch `hello`, committed and pushed (the branch and file confirmed through Forgejo's API). The token was in neither the container's environment nor any process's argv or environ; it existed only in `git-credentials/token-0` (mode 600). A `--no-github-credentials` session started (its clone authenticated) but its `git push` failed with "could not read Username", and it had no `git-credentials` directory.
- [x] (2026-12-03 01:00Z) Installed on the development host (`just install`, `mj daemon restart`: daemon build b102d846) and added the `[[git.credentials]]` entry to its configuration; `mj doctor` reports the configuration valid.

## Surprises & Discoveries

- Observation: Forgejo accepts an access token as the HTTP basic-auth password with any username.
  Evidence: `git ls-remote` with helper output `username=owner` and `username=someone-else`, same token, both listed `refs/heads/main`.
- Observation: for credentialed GitHub sessions in containers, the first clone does not use the token on standard input; the token is a secret in the container's environment (`GH_TOKEN`) and the clone uses `gh auth git-credential`. Only credential-free sessions use the standard-input form (`ProvisionOptions.github_token` is `session.no_github_credentials.then_some(github_token)` in `mj-controller/src/controller/provisioning.rs`).
  Evidence: `provision_session_target_with_failure_disposition` in that file.
- Observation: a configuration validation error reaches the person through serde's `try_from`, which prints only the outermost message, so an error with its reason in an anyhow context showed only the entry's label.
  Evidence: the round-trip test saw "[[git.credentials]] entry 1 (https://github.com/)" with no reason; `GitConfig::validate` now folds the reason into the message.
- Observation: `install_inherited_git_settings` (which writes the container's `~/.gitconfig`) runs after the clone, in `connect_and_start_worker`, so the clone cannot get forge credentials from the container's global Git configuration.

## Decision Log

- Decision: one mechanism for forge credentials on every container session: the first clone receives the token on standard input with a credential helper scoped to the forge URL (as credential-free GitHub sessions already do), and the running session reads a token file installed beside its worker through a helper in an included Git configuration file.
  Rationale: the environment-secret path GitHub uses for credentialed sessions fixes the token when the container is created and needs a seeding step in the worker; the standard-input form already exists, keeps the token out of argv, environment and disk during the clone, and works for both credentialed and credential-free sessions. One path is simpler to keep correct than two.
  Date/Author: 2026-12-02, Claude (pi-mj fork work for the repository owner).
- Decision: configuration is a list `[[git.credentials]]` with `url`, optional `username` (default `git`), and `token_path`, read afresh from the file whenever it is used, like `[github] session_token_path`.
  Rationale: one token per forge, scoped by URL as Git scopes `credential.<url>.*`. A file path keeps the secret out of `config.toml`. Forgejo and Gitea ignore the username; GitLab needs a non-empty one; a user who needs a specific one can set it.
- Decision: GitHub's hosts (`github.com`, `gist.github.com`) are refused in `[[git.credentials]]`.
  Rationale: GitHub already has its own credential path (`[github]`); two helpers for one host would compete.
- Decision: only `http` and `https` URLs; the token is a password for HTTP basic authentication.
  Rationale: SSH needs keys, which Mjolnir does not distribute. Plain `http` is allowed because a forge on a private network (for example a WireGuard address) is the motivating case; the documentation says that `http` sends the token unencrypted on the network path.
- Decision: bare targets (localhost and bare SSH hosts) get no forge files; they use the host's own Git configuration, as they do for GitHub.
  Rationale: matches `inherits_controller_git_settings` in `mj-controller/src/controller/provisioning.rs` and the repository rule that bare targets use the host's Git configuration.
- Decision: the credential-free choice (`no_github_credentials`) withholds forge credentials from the running session too.
  Rationale: the choice exists so that an agent cannot push or act with the person's identity; a forge token would defeat it. The first clone is still authenticated so the session can start, as for GitHub.

- Decision: the install runs before a worker start only when `[[git.credentials]]` is non-empty; with none configured nothing runs on the target.
  Rationale: running it on every worker start would add a command on the target (an SSH round trip for remote targets) for every person, including those without a forge. The cost: removing all entries from the configuration does not remove token files from sessions that already exist (they are removed when such a session is destroyed); removing one entry while others remain does reach them at their next worker start.
  Date/Author: 2026-12-02, Claude.

## Outcomes & Retrospective

Container sessions now clone private repositories from a self-hosted forge and push branches back, with the token kept out of argv, environments and Git configuration files; a credential-free session gets none. The work followed the GitHub token's two paths but used one mechanism for both of a forge token's uses (stdin for the clone, an installed file read by a URL-scoped helper for the session), which kept the change small: no new environment secrets, no worker seeding, and old controllers and workers mix safely because a missing include is ignored. Remaining limitation, by decision: removing every `[[git.credentials]]` entry does not reach sessions that already exist. Lesson: a configuration error's reason must be in its message, not an anyhow context, because serde prints only the outermost message.

## Context and Orientation

Mjolnir runs coding agents in sessions. A session lives on a target: this machine directly (a "bare" target, `LocalBare`), another machine over SSH, or a container run by Podman or Docker on this or another machine. For a container session the project is not mounted: Mjolnir clones it inside the container from the project's network Git remote, then starts a worker process (`mj-worker`) there that runs the agent. The daemon (the long-running `mj daemon-run` process) is also called the controller.

Credentials for Git over HTTP are answered by a Git "credential helper": a program Git runs with the argument `get`, which prints `username=...` and `password=...` lines. Git chooses helpers by matching the remote URL against keys of the form `credential.<url>.helper`; an empty value clears the helpers configured earlier for that URL, so `credential.<url>.helper=` followed by a new helper makes the new one the only one.

The GitHub path, which this work parallels, is spread over these files:

`mj-core/src/config/github.rs` defines `GithubConfig` (`[github]` in `config.toml`), including `session_token_path`. `mj-core/src/config.rs` holds the top-level `Config` struct and its `validate`.

`mj-core/src/remote_git.rs` parses and validates Git URLs (`network_url`, `is_github_https_url`) and builds `github_token_credential_config()`, the `-c credential.https://github.com.helper=...` arguments whose helper prints the token from the `GH_TOKEN` environment variable.

`mj-targets/src/targets/bootstrap.rs` builds the clone commands: `clone_commands(bundle, workspace, github_token, wrap)` and `clone_with_github_token(args, token)`, which wraps one `git clone`/`fetch` in `sh -c 'IFS= read -r GH_TOKEN; export GH_TOKEN; exec "$@"'` with the token on standard input. `clone_commands` is called from `mj-targets/src/targets/provision.rs` (one call per target kind, inside `provision_plan_named` and friends, with `ProvisionOptions.github_token`), from `mj-targets/src/targets/recovery.rs` (re-cloning on resume), from `provision_local_bundle_plan` and from `provision_on_locator_plan` (AWS).

`mj-controller/src/controller/provisioning.rs` decides the GitHub token for a new session (`github_token_for_session`) and builds the provisioning plan. `install_inherited_git_settings` there writes allow-listed host Git settings into a container's `~/.gitconfig`.

`mj-worker-staging/src/worker_binary/session_token.rs` reads `[github] session_token_path` and writes the token to `<worker root>/github-token` on the target (`write_session_github_token`, a small `sh` script fed the token on standard input). It is called before every worker start from `start_worker` in `mj-worker-staging/src/worker_binary/process.rs` and from the restart path in `mj-session-runtime/src/session_manager/recovery.rs`, both skipped for credential-free sessions.

`mj-worker/src/worker_runtime/unix/git_env.rs` builds the session's own Git configuration file (named by `GIT_CONFIG_GLOBAL` for the agent's processes) in `configure_git_config_file`: it includes the user's global Git configuration, then an inherited-settings file, then sets GitHub helpers. For credential-free sessions `configure_git_without_credentials` writes a configuration that includes nothing.

`mj-controller/src/migrate/rewrite.rs` and `mj-controller/src/migrate/preflight.rs` relocate credential file paths when `mj migrate` moves a store to another machine.

## Plan of Work

Milestone 1 adds the configuration and the pure logic, in `mj-core`. Create `mj-core/src/config/git.rs` with `GitConfig { credentials: Vec<GitCredentialConfig> }` and `GitCredentialConfig { url: String, username: Option<String>, token_path: PathBuf }`, serde with `#[serde(default)]` and `skip_serializing_if` for an empty list, and `validate()`: each `url` parses as a URL with scheme `http` or `https` and a host, is not a GitHub host, has no userinfo, query or fragment; `token_path` passes `crate::path_input::validate_absolute_input` (which accepts `~`); `username`, when set, is non-empty and has no whitespace or control characters; no two entries have the same normalized URL. Add `pub git: GitConfig` to `Config` in `mj-core/src/config.rs` (with `#[serde(default, skip_serializing_if = "GitConfig::is_default")]` like its neighbours) and call `self.git.validate()` from `Config::validate`. In `mj-core/src/remote_git.rs` add `TokenCredential { url: String, username: String, token: String }` (with a `Debug` that hides the token), `fn token_credential_for<'a>(credentials: &'a [TokenCredential], url: &str) -> Option<&'a TokenCredential>` implementing Git's URL matching (same scheme, host compared case-insensitively, same port after applying the scheme's default, and the credential's path a prefix of the URL's path on `/` boundaries; the longest matching credential path wins), `fn token_credential_clone_config(url: &str, username: &str) -> Vec<String>` (the `-c` arguments that clear helpers for that URL and add one printing the username and `password=$MJ_GIT_TOKEN`), and `fn session_credential_gitconfig(entries: &[(String, String, String)]) -> String` that renders, for each `(url, username, token file path)`, a `[credential "<url>"]` section with `helper =` then `helper = "!f() { ...; }; f"` reading the file each time. In `mj-core/src/config/git.rs` add `fn read_tokens(&self) -> Result<Vec<TokenCredential>>`, reading each `token_path` (after `crate::path_input::expand_local`) through `crate::credentials::validate_opaque_token` with the label `Git token` and the GitHub limit.

Milestone 2 threads the credentials into the clone. Change `clone_commands` in `mj-targets/src/targets/bootstrap.rs` to take `credentials: CloneCredentials<'_>` (a small struct with `github_token: Option<&str>` and `git: &[TokenCredential]`) in place of `github_token`. Its `wrap_fetch` keeps the GitHub branch and adds: when `token_credential_for(git, url)` matches and the command fetches, wrap it with `clone_with_token(args, token, config_args)`, a generalization of `clone_with_github_token` that reads the token into `MJ_GIT_TOKEN`. Add `git_credentials: &[TokenCredential]` to `ProvisionOptions` and pass it through `provision_plan_named`, `provision_local_bundle_plan`, `provision_on_locator_plan`, and the recovery functions, whose callers in `mj-controller` read `self.config.git.read_tokens()?` once per provisioning or resume and pass the slice. Forge credentials are passed regardless of the credential-free choice.

Milestone 3 gives the running session its credentials. In `mj-worker-staging/src/worker_binary/session_token.rs` add `install_session_git_credentials(credentials: &[TokenCredential], executor, locator, worker_root)` that writes, with one `sh` script fed the tokens on standard input one per line, `<worker root>/git-credentials/token-<n>` (mode 600, each through a temporary file and `mv`), then `<worker root>/git-credentials/config` (the rendered `session_credential_gitconfig`, naming the absolute token paths), then removes `token-<n>` files beyond the count; with an empty list it removes the directory. Call it in `start_worker` and the recovery restart, right beside the GitHub token install: for non-bare locators, with the credentials when the session is credentialed and with an empty list when it is credential-free. In `mj-worker/src/worker_runtime/unix/git_env.rs`, `configure_git_config_file` gains an include of `<worker root>/git-credentials/config` after the inherited include and before the GitHub helper lines (Git ignores a missing include, so older controllers are unaffected); the credential-free configuration does not include it.

Milestone 4 covers `mj migrate` (relocate each `token_path` in `rewrite.rs` and check it in `preflight.rs`, as for `session_token_path`) and documentation: the configuration reference and the containers page under `docs/src/content/docs/`, and a how-to for running Forgejo for Mjolnir under `contrib/forgejo/README.md`.

Milestone 5 proves it end to end in an isolated instance and then installs.

## Concrete Steps

All commands run from the repository root unless stated. Build and test outside any sandbox.

    cargo check -p brokk-mj-core -p brokk-mj-targets -p brokk-mj-controller -p brokk-mj-worker-staging -p brokk-mj-session-runtime -p brokk-mj-worker-runtime --all-targets
    cargo test -p brokk-mj-core token_credential
    cargo test -p brokk-mj-targets clone_commands
    cargo test -p brokk-mj-worker-runtime git_credentials
    cargo clippy -p <each changed crate> --all-targets -- -D warnings

## Validation and Acceptance

Tests protect the security boundary and the integration with Git: a forge token is offered only to URLs that match its credential (another host, another port, another scheme, or a path outside the credential's path get nothing); the clone command for a matching repository carries the token only on standard input, never in its arguments; the session Git configuration, read by a real `git credential fill`, answers the forge URL with the token from the file and answers nothing for other hosts, and a credential-free configuration answers nothing.

End to end, in an isolated instance `mj --instance forgetest` whose `config.toml` has the `[[git.credentials]]` entry: creating a Podman session on a private forge repository succeeds (before the change it fails with "could not read Username"), and asking the agent to push a branch makes that branch appear on the forge.

## Idempotence and Recovery

Installing the credential files is repeated before every worker start and is idempotent. Removing `[[git.credentials]]` from the configuration removes the files at the next worker start. Nothing is stored in the session database.

## Artifacts and Notes

(Evidence is added as milestones complete.)

## Interfaces and Dependencies

No new dependencies; `url` is already used by `mj-core/src/remote_git.rs`.

In `mj-core/src/config/git.rs`:

    pub struct GitConfig { pub credentials: Vec<GitCredentialConfig> }
    pub struct GitCredentialConfig { pub url: String, pub username: Option<String>, pub token_path: PathBuf }
    impl GitConfig { pub fn is_default(&self) -> bool; pub fn validate(&self) -> Result<()>; pub fn read_tokens(&self) -> Result<Vec<TokenCredential>>; }

In `mj-core/src/remote_git.rs`:

    pub struct TokenCredential { pub url: String, pub username: String, pub token: String }
    pub fn token_credential_for<'a>(credentials: &'a [TokenCredential], url: &str) -> Option<&'a TokenCredential>;
    pub fn token_credential_clone_config(url: &str, username: &str) -> Vec<String>;
    pub fn session_credential_gitconfig(entries: &[(String, String, String)]) -> String;

Revision 2026-12-03: milestones 1 to 5 completed and recorded; the test instance's evidence is in Progress; Outcomes written. The plan's example addresses use documentation ranges (192.0.2.0/24, git.example) rather than the development host's.
