// fork: Credentials for Git forges other than GitHub, given to sessions.
// Port of fork's mj-core/src/config/git.rs.
//
// GitHub has its own path (`[github]`). A self-hosted forge such as Forgejo
// or Gitea is reached over HTTP(S) with an access token as the basic-auth
// password; each `[[git.credentials]]` entry names the URL it covers and a
// controller-side file holding the token. The file is read afresh whenever a
// session is provisioned, resumed or has its worker started, so replacing
// the token needs no restart.

package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"unicode"
)

// DefaultGitCredentialUsername is the user name sent when an entry names none.
const DefaultGitCredentialUsername = "git"

// GitConfig is `[git]` in `config.toml`.
type GitConfig struct {
	// Credentials has one entry per forge (or per path on a forge), matched
	// against a repository's remote URL the way Git matches `credential.<url>` keys.
	Credentials []GitCredentialConfig `json:"credentials,omitempty" toml:"credentials,omitempty"`
}

// GitCredentialConfig is `[[git.credentials]]`: a token for one forge URL.
type GitCredentialConfig struct {
	// URL is the `http://` or `https://` URL the token is offered to, for example
	// `https://git.example.com/`. A path limits it to repositories below it.
	URL string `json:"url" toml:"url"`
	// Username is the user name sent with the token. Forgejo and Gitea ignore it;
	// GitLab needs a non-empty one. Defaults to DefaultGitCredentialUsername.
	Username *string `json:"username,omitempty" toml:"username,omitempty"`
	// TokenPath is the controller-side file holding the token. Its contents are
	// never written to `config.toml`.
	TokenPath string `json:"token_path" toml:"token_path"`
}

func (g GitConfig) MarshalJSON() ([]byte, error) {
	var object serdeObject
	object.fieldUnless(len(g.Credentials) == 0, "credentials", g.Credentials)
	return object.finish()
}

func (g *GitConfig) UnmarshalJSON(data []byte) error {
	type plain GitConfig
	var value plain
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	*g = GitConfig(value)
	return nil
}

func (c *GitCredentialConfig) UnmarshalJSON(data []byte) error {
	fields, err := decodeObject(data)
	if err != nil {
		return err
	}
	if _, ok := fields["url"]; !ok {
		return missingField("url")
	}
	if _, ok := fields["token_path"]; !ok {
		return missingField("token_path")
	}
	type plain GitCredentialConfig
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var value plain
	if err := decoder.Decode(&value); err != nil {
		return err
	}
	*c = GitCredentialConfig(value)
	return nil
}

// IsDefault reports whether no forge credentials are configured.
func (g GitConfig) IsDefault() bool {
	return len(g.Credentials) == 0
}

// Validate checks every configured forge credential entry.
func (g GitConfig) Validate() error {
	seen := make([]string, 0, len(g.Credentials))
	for index, entry := range g.Credentials {
		label := fmt.Sprintf("[[git.credentials]] entry %d (%s)", index+1, entry.URL)
		normalized, err := credentialURL(entry.URL)
		if err != nil {
			return fmt.Errorf("%s: %w", label, err)
		}
		if entry.Username != nil {
			username := *entry.Username
			if username == "" || strings.ContainsFunc(username, func(r rune) bool {
				return unicode.IsSpace(r) || unicode.IsControl(r)
			}) {
				return fmt.Errorf("%s: username must be non-empty and contain no whitespace", label)
			}
		}
		if err := ValidateAbsoluteInput(entry.TokenPath); err != nil {
			return fmt.Errorf("%s: token_path: %w", label, err)
		}
		if slices.Contains(seen, normalized) {
			return fmt.Errorf("%s: another entry already covers %s", label, normalized)
		}
		seen = append(seen, normalized)
	}
	return nil
}

// ReadTokens reads every configured token file now. A configured file that is
// missing or malformed is an error: a session would otherwise start without
// the access its person set up, and fail far from the cause.
func (g GitConfig) ReadTokens() ([]TokenCredential, error) {
	credentials := make([]TokenCredential, 0, len(g.Credentials))
	for _, entry := range g.Credentials {
		path, err := ExpandLocal(entry.TokenPath)
		if err != nil {
			return nil, fmt.Errorf("resolve [[git.credentials]] token_path: %w", err)
		}
		read := func() (string, error) {
			info, err := os.Stat(path)
			if err != nil {
				return "", err
			}
			if !info.Mode().IsRegular() {
				return "", errors.New("the token must be a regular file")
			}
			file, err := os.Open(path)
			if err != nil {
				return "", err
			}
			defer func() { _ = file.Close() }()
			raw, err := io.ReadAll(io.LimitReader(file, MaxGithubTokenBytes+1))
			if err != nil {
				return "", err
			}
			return validateOpaqueToken("Git token", MaxGithubTokenBytes, raw)
		}
		token, err := read()
		if err != nil {
			return nil, fmt.Errorf("read the [[git.credentials]] token for %s from %s: %w", entry.URL, path, err)
		}
		normalized, err := credentialURL(entry.URL)
		if err != nil {
			return nil, err
		}
		username := DefaultGitCredentialUsername
		if entry.Username != nil {
			username = *entry.Username
		}
		credentials = append(credentials, TokenCredential{
			URL:      normalized,
			Username: username,
			Token:    token,
		})
	}
	return credentials, nil
}

// credentialURL validates an entry's URL and returns the form written into
// Git's configuration: the URL as entered, with a trailing `/` added to a bare
// host so `credential."<url>"` keys look alike.
func credentialURL(rawURL string) (string, error) {
	if strings.TrimSpace(rawURL) != rawURL {
		return "", errors.New("the URL must not have surrounding whitespace")
	}
	parsed, err := parseRustURLWithError(rawURL)
	if err != nil {
		return "", fmt.Errorf("parse URL %s: %w", RustDebugString(rawURL), err)
	}
	if parsed.scheme != "http" && parsed.scheme != "https" {
		return "", errors.New("the URL must start with http:// or https:// (tokens are HTTP passwords; SSH remotes need keys)")
	}
	if !parsed.hasHost || parsed.host == "" {
		return "", errors.New("the URL has no host")
	}
	if parsed.username != "" || parsed.password != nil {
		return "", errors.New("the URL must not contain a user name or password; use username and token_path")
	}
	if parsed.query != nil || parsed.fragment != nil {
		return "", errors.New("the URL must not have a query or fragment")
	}
	host := strings.ToLower(strings.TrimRight(parsed.host, "."))
	switch host {
	case "github.com", "gist.github.com", "www.github.com":
		return "", errors.New("GitHub has its own credentials; configure them under [github]")
	}
	return parsed.String(), nil
}
