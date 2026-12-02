//! Credentials for Git forges other than GitHub, given to sessions.
//!
//! GitHub has its own path (`[github]`). A self-hosted forge such as Forgejo
//! or Gitea is reached over HTTP(S) with an access token as the basic-auth
//! password; each `[[git.credentials]]` entry names the URL it covers and a
//! controller-side file holding the token. The file is read afresh whenever a
//! session is provisioned, resumed or has its worker started, so replacing
//! the token needs no restart.

use std::path::PathBuf;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};

use crate::remote_git::TokenCredential;

/// `[git]` in `config.toml`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GitConfig {
    /// One entry per forge (or per path on a forge), matched against a
    /// repository's remote URL the way Git matches `credential.<url>` keys.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub credentials: Vec<GitCredentialConfig>,
}

/// `[[git.credentials]]`: a token for one forge URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GitCredentialConfig {
    /// `http://` or `https://` URL the token is offered to, for example
    /// `https://git.example.com/`. A path limits it to repositories below it.
    pub url: String,
    /// User name sent with the token. Forgejo and Gitea ignore it; GitLab
    /// needs a non-empty one. Defaults to [`DEFAULT_GIT_CREDENTIAL_USERNAME`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Controller-side file holding the token. Its contents are never
    /// written to `config.toml`.
    pub token_path: PathBuf,
}

/// The user name sent when an entry names none.
pub const DEFAULT_GIT_CREDENTIAL_USERNAME: &str = "git";

impl GitConfig {
    pub fn is_default(&self) -> bool {
        self.credentials.is_empty()
    }

    pub fn validate(&self) -> Result<()> {
        let mut seen = Vec::new();
        for (index, entry) in self.credentials.iter().enumerate() {
            let label = format!("[[git.credentials]] entry {} ({})", index + 1, entry.url);
            // Config errors reach the person through serde, which shows only
            // the outermost message: put the reason in it.
            let url = credential_url(&entry.url)
                .map_err(|error| anyhow::anyhow!("{label}: {error:#}"))?;
            if let Some(username) = &entry.username {
                ensure!(
                    !username.is_empty()
                        && !username
                            .chars()
                            .any(|c| c.is_whitespace() || c.is_control()),
                    "{label}: username must be non-empty and contain no whitespace"
                );
            }
            crate::path_input::validate_absolute_input(&entry.token_path)
                .map_err(|error| anyhow::anyhow!("{label}: token_path: {error:#}"))?;
            ensure!(
                !seen.contains(&url),
                "{label}: another entry already covers {url}"
            );
            seen.push(url);
        }
        Ok(())
    }

    /// Read every configured token now. A configured file that is missing or
    /// malformed is an error: a session would otherwise start without the
    /// access its person set up, and fail far from the cause.
    pub fn read_tokens(&self) -> Result<Vec<TokenCredential>> {
        self.credentials
            .iter()
            .map(|entry| {
                let path = crate::path_input::expand_local(&entry.token_path)
                    .context("resolve [[git.credentials]] token_path")?;
                let read = || -> Result<String> {
                    ensure!(
                        std::fs::metadata(&path)?.is_file(),
                        "the token must be a regular file"
                    );
                    let bytes = std::fs::read(&path)?;
                    Ok(crate::credentials::validate_opaque_token(
                        "Git token",
                        crate::credentials::MAX_GITHUB_TOKEN_BYTES,
                        &bytes,
                    )?
                    .to_owned())
                };
                let token = read().with_context(|| {
                    format!(
                        "read the [[git.credentials]] token for {} from {}",
                        entry.url,
                        path.display()
                    )
                })?;
                Ok(TokenCredential {
                    url: credential_url(&entry.url)?,
                    username: entry
                        .username
                        .clone()
                        .unwrap_or_else(|| DEFAULT_GIT_CREDENTIAL_USERNAME.to_owned()),
                    token,
                })
            })
            .collect()
    }
}

/// Validate an entry's URL and return the form written into Git's
/// configuration: the URL as entered, with a trailing `/` added to a bare
/// host so `credential."<url>"` keys look alike.
fn credential_url(url: &str) -> Result<String> {
    let parsed = url::Url::parse(url.trim()).with_context(|| format!("parse URL {url:?}"))?;
    ensure!(
        url.trim() == url,
        "the URL must not have surrounding whitespace"
    );
    ensure!(
        matches!(parsed.scheme(), "http" | "https"),
        "the URL must start with http:// or https:// (tokens are HTTP passwords; SSH remotes need keys)"
    );
    let Some(host) = parsed.host_str() else {
        bail!("the URL has no host");
    };
    ensure!(
        parsed.username().is_empty() && parsed.password().is_none(),
        "the URL must not contain a user name or password; use username and token_path"
    );
    ensure!(
        parsed.query().is_none() && parsed.fragment().is_none(),
        "the URL must not have a query or fragment"
    );
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    ensure!(
        !matches!(
            host.as_str(),
            "github.com" | "gist.github.com" | "www.github.com"
        ),
        "GitHub has its own credentials; configure them under [github]"
    );
    Ok(parsed.to_string())
}
