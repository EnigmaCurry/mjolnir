//! The session GitHub token a person configured for their sessions: reading
//! it on the controller's machine and installing it beside a worker.

use super::*;
use mj_core::config::GithubConfig;
use mj_core::targets::SshTrafficClass;
use std::fs;

/// Read the controller-side override afresh; missing is an error when configured.
pub fn configured_session_github_token(github: &GithubConfig) -> Result<Option<String>> {
    use std::io::Read;

    let Some(path) = &github.session_token_path else {
        return Ok(None);
    };
    let path =
        mj_core::path_input::expand_local(path).context("resolve [github] session_token_path")?;
    let read = || -> Result<String> {
        ensure!(
            fs::metadata(&path)?.is_file(),
            "session token must be a regular file"
        );
        let file = fs::File::open(&path)?;
        let mut bytes = Vec::new();
        file.take(mj_core::credentials::MAX_GITHUB_TOKEN_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        Ok(mj_core::credentials::validate_github_token(&bytes)?.to_owned())
    };
    read()
        .map(Some)
        .with_context(|| format!("read [github] session_token_path {}", path.display()))
}

/// Refresh the override before a worker starts, including retained workers.
/// Lifecycle ownership excludes periodic reconciliation while this runs.
pub fn install_configured_session_github_token(
    github: &GithubConfig,
    executor: &impl CommandExecutor,
    locator: &mj_core::targets::TargetLocator,
    worker_root: &str,
) -> Result<()> {
    let Some(token) = configured_session_github_token(github)? else {
        return Ok(());
    };
    write_session_github_token(&token, executor, locator, worker_root)
}

/// Write a GitHub token beside a worker whose root must already exist.
///
/// The caller owns where the token came from; a retained session with no live
/// actor still receives a renewed App token this way.
pub fn write_session_github_token(
    token: &str,
    executor: &impl CommandExecutor,
    locator: &mj_core::targets::TargetLocator,
    worker_root: &str,
) -> Result<()> {
    const INSTALL: &str = r#"set -eu
umask 077
root=$1
path=$root/github-token
if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then
    echo 'session GitHub token is not a regular file' >&2; exit 1
fi
[ -d "$root" ] || { echo 'session worker root is missing' >&2; exit 1; }
temporary=$(mktemp "$root/github-token.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
cat > "$temporary"
mv -f -- "$temporary" "$path"
"#;
    let mut bytes = token.as_bytes().to_vec();
    bytes.push(b'\n');
    // A token is a few bytes and a session waits on it, so it must not queue
    // behind bulk transfers to the same target.
    let command = targets::locator_command(
        SshTrafficClass::Control,
        locator,
        vec![
            "sh".into(),
            "-c".into(),
            INSTALL.into(),
            "mj-session-github-token".into(),
            worker_root.into(),
        ],
    )
    .purpose("install configured session GitHub token")
    .with_sensitive_stdin(bytes);
    execute_checked(executor, command)?;
    Ok(())
}

/// Install a session's forge credentials beside its worker, whose root must
/// already exist: `git-credentials/token-<n>` (each replaced atomically) and
/// then `git-credentials/config`, the helpers that read them, which the
/// worker includes in the session's Git configuration. An empty list removes
/// the directory, for a credential-free session or when none are configured.
///
/// Repeated before every worker start, so a replaced token file or a changed
/// `[[git.credentials]]` reaches the session at its next start. Tokens travel
/// on stdin, never in argv.
pub fn install_session_git_credentials(
    credentials: &[mj_core::remote_git::TokenCredential],
    executor: &impl CommandExecutor,
    locator: &mj_core::targets::TargetLocator,
    worker_root: &str,
) -> Result<()> {
    const INSTALL: &str = r#"set -eu
umask 077
root=$1
count=$2
config=$3
dir=$root/git-credentials
[ -d "$root" ] || { echo 'session worker root is missing' >&2; exit 1; }
if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
    echo 'session Git credentials path is not a directory' >&2; exit 1
fi
if [ "$count" -eq 0 ]; then
    rm -rf -- "$dir"
    exit 0
fi
mkdir -p -- "$dir"
i=0
while [ "$i" -lt "$count" ]; do
    IFS= read -r token || { echo 'a session Git token is missing' >&2; exit 1; }
    temporary=$(mktemp "$dir/token-$i.XXXXXXXX")
    printf '%s\n' "$token" > "$temporary"
    mv -f -- "$temporary" "$dir/token-$i"
    i=$((i + 1))
done
temporary=$(mktemp "$dir/config.XXXXXXXX")
printf '%s' "$config" > "$temporary"
mv -f -- "$temporary" "$dir/config"
for file in "$dir"/token-*; do
    [ -e "$file" ] || continue
    number=${file##*/token-}
    case $number in
        ''|*[!0-9]*) rm -f -- "$file" ;;
        *) [ "$number" -lt "$count" ] || rm -f -- "$file" ;;
    esac
done
"#;
    ensure!(
        worker_root.starts_with('/'),
        "session worker root {worker_root} is not an absolute path"
    );
    let directory = format!(
        "{}/{}",
        worker_root.trim_end_matches('/'),
        mj_core::worker_launch::SESSION_GIT_CREDENTIALS_DIRECTORY
    );
    let config = mj_core::remote_git::session_credential_gitconfig(
        &credentials
            .iter()
            .enumerate()
            .map(|(index, credential)| {
                (
                    credential.url.clone(),
                    credential.username.clone(),
                    format!("{directory}/token-{index}"),
                )
            })
            .collect::<Vec<_>>(),
    )?;
    let mut input = Vec::new();
    for credential in credentials {
        input.extend_from_slice(credential.token.as_bytes());
        input.push(b'\n');
    }
    let command = targets::locator_command(
        SshTrafficClass::Control,
        locator,
        vec![
            "sh".into(),
            "-c".into(),
            INSTALL.into(),
            "mj-session-git-credentials".into(),
            worker_root.into(),
            credentials.len().to_string(),
            config,
        ],
    )
    .purpose("install session Git forge credentials")
    .with_sensitive_stdin(input);
    execute_checked(executor, command)?;
    Ok(())
}

/// Whether a target gets forge credentials from Mjolnir. Bare targets (this
/// machine, or a host over SSH without a container) use that host's own Git
/// configuration instead, as they do for GitHub.
pub fn receives_session_git_credentials(locator: &mj_core::targets::TargetLocator) -> bool {
    !matches!(
        locator,
        mj_core::targets::TargetLocator::LocalBare { .. }
            | mj_core::targets::TargetLocator::SshBare { .. }
            | mj_core::targets::TargetLocator::SshHostBare { .. }
    )
}

/// Install the configured forge credentials before a worker starts, or
/// remove them for a credential-free session. Does nothing for a bare
/// target or when `[[git.credentials]]` is empty: removing entries from the
/// configuration therefore reaches new sessions, not ones already created.
pub fn install_configured_session_git_credentials(
    git: &mj_core::config::GitConfig,
    no_credentials: bool,
    executor: &impl CommandExecutor,
    locator: &mj_core::targets::TargetLocator,
    worker_root: &str,
) -> Result<()> {
    if git.credentials.is_empty() || !receives_session_git_credentials(locator) {
        return Ok(());
    }
    let credentials = if no_credentials {
        Vec::new()
    } else {
        git.read_tokens()?
    };
    install_session_git_credentials(&credentials, executor, locator, worker_root)
}
