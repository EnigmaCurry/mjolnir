// fork: Tests for [[git.credentials]] configuration and token reading.
// Port of git_credentials_load_from_toml_and_survive_a_save from fork's mj-core/src/config/tests.rs.

package core

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestGitCredentialsLoadFromTOML(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "config.toml")
	contents := fmt.Sprintf("version = %d\n"+
		"[[git.credentials]]\n"+
		"url = \"http://192.0.2.10:3000\"\n"+
		"token_path = \"~/.config/forgejo/token\"\n"+
		"[[git.credentials]]\n"+
		"url = \"https://git.example/team/\"\n"+
		"username = \"bot\"\n"+
		"token_path = \"/srv/team-token\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}

	config, err := ConfigLoadFrom(path)
	if err != nil {
		t.Fatalf("ConfigLoadFrom failed: %v", err)
	}
	if len(config.Git.Credentials) != 2 {
		t.Fatalf("expected 2 credentials, got %d", len(config.Git.Credentials))
	}
	if config.Git.Credentials[1].Username == nil || *config.Git.Credentials[1].Username != "bot" {
		t.Fatalf("entry 1 username = %v, want bot", config.Git.Credentials[1].Username)
	}
	if err := config.SaveTo(path); err != nil {
		t.Fatalf("SaveTo failed: %v", err)
	}
	reloaded, err := ConfigLoadFrom(path)
	if err != nil {
		t.Fatalf("ConfigLoadFrom after SaveTo failed: %v", err)
	}
	if !reflect.DeepEqual(reloaded.Git, config.Git) {
		t.Fatalf("reloaded Git = %+v, want %+v", reloaded.Git, config.Git)
	}

	// GitHub keeps its own credentials; an entry for it is refused on load.
	githubEntry := fmt.Sprintf("version = %d\n"+
		"[[git.credentials]]\n"+
		"url = \"https://github.com/\"\n"+
		"token_path = \"/srv/token\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(githubEntry), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(path); err == nil || !strings.Contains(err.Error(), "[github]") {
		t.Fatalf("expected [github] refusal, got %v", err)
	}

	// Duplicate normalized URLs are refused.
	dupURL := fmt.Sprintf("version = %d\n"+
		"[[git.credentials]]\n"+
		"url = \"https://git.example\"\n"+
		"token_path = \"/srv/a\"\n"+
		"[[git.credentials]]\n"+
		"url = \"https://git.example:443/\"\n"+
		"token_path = \"/srv/b\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(dupURL), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(path); err == nil {
		t.Fatal("expected duplicate normalized URL to be refused")
	}

	// Unknown field inside [[git.credentials]] is refused.
	unknownField := fmt.Sprintf("version = %d\n"+
		"[[git.credentials]]\n"+
		"url = \"https://git.example/\"\n"+
		"token_path = \"/srv/a\"\n"+
		"token = \"inline-secret\"\n", ConfigVersion)
	if err := os.WriteFile(path, []byte(unknownField), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConfigLoadFrom(path); err == nil {
		t.Fatal("expected inline unknown field token to be refused")
	}
}

func TestGitConfigReadTokensValidatesRegularFileAndOpaqueToken(t *testing.T) {
	directory := t.TempDir()
	tokenFile := filepath.Join(directory, "forge-token")
	if err := os.WriteFile(tokenFile, []byte("forge_secret_123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := GitConfig{
		Credentials: []GitCredentialConfig{
			{URL: "http://192.0.2.10:3000", TokenPath: tokenFile},
		},
	}
	tokens, err := cfg.ReadTokens()
	if err != nil {
		t.Fatalf("ReadTokens failed: %v", err)
	}
	if len(tokens) != 1 || tokens[0].URL != "http://192.0.2.10:3000/" ||
		tokens[0].Username != DefaultGitCredentialUsername || tokens[0].Token != "forge_secret_123" {
		t.Fatalf("unexpected tokens: %q %q", tokens[0].URL, tokens[0].Username)
	}
	// Formatting must redact the token.
	if strings.Contains(fmt.Sprintf("%v %+v %#v", tokens[0], tokens[0], tokens[0]), "forge_secret_123") {
		t.Fatal("TokenCredential formatting leaked token")
	}

	// Whitespace in token is refused.
	if err := os.WriteFile(tokenFile, []byte("bad token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.ReadTokens(); err == nil {
		t.Fatal("expected token with whitespace to be refused")
	}

	// Missing token file is refused.
	if err := os.Remove(tokenFile); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.ReadTokens(); err == nil {
		t.Fatal("expected missing token file to be refused")
	}
}
