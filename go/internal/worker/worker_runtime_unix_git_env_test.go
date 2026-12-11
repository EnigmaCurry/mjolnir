//go:build unix

// fork: Tests for session forge credentials in worker Git environment.
// Port of session_git_reads_forge_credentials_only_when_credentialed from fork's mj-worker.

package worker

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestSessionGitReadsForgeCredentialsOnlyWhenCredentialed(t *testing.T) {
	fill := func(noCredentials bool) core.CommandOutput {
		t.Helper()
		directory := t.TempDir()
		home := filepath.Join(directory, "home")
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
		credentialsDir := filepath.Join(directory, GitCredentialsDirectory)
		if err := os.MkdirAll(credentialsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		tokenFile := filepath.Join(credentialsDir, "token-0")
		if err := os.WriteFile(tokenFile, []byte("forge-secret-token\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		rendered, err := core.SessionCredentialGitconfig([]core.SessionGitCredentialFile{
			{
				URL:       "http://192.0.2.10:3000/",
				Username:  "git",
				TokenFile: tokenFile,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(credentialsDir, "config"), []byte(rendered), 0o600); err != nil {
			t.Fatal(err)
		}

		env := map[string]string{
			"HOME": home,
			"PATH": os.Getenv("PATH"),
		}
		if err := ConfigureGithubCLI(directory, env, &home, nil, noCredentials); err != nil {
			t.Fatal(err)
		}
		env["GIT_CONFIG_NOSYSTEM"] = "1"
		env["GIT_TERMINAL_PROMPT"] = "0"

		cmd := exec.Command("git", "credential", "fill")
		cmd.Env = nil
		for k, v := range env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		result, err := core.RunWithInput(cmd, []byte("protocol=http\nhost=192.0.2.10:3000\npath=me/repo.git\n\n"))
		if err != nil {
			t.Fatal(err)
		}
		return core.CommandOutput{
			Status: result.Status.ExitCode(),
			Stdout: result.Stdout,
			Stderr: result.Stderr,
		}
	}

	credentialed := fill(false)
	if credentialed.Status != 0 {
		t.Fatalf("credentialed git credential fill failed (%d): %s", credentialed.Status, credentialed.Stderr)
	}
	stdout := string(credentialed.Stdout)
	if !strings.Contains(stdout, "username=git\n") || !strings.Contains(stdout, "password=forge-secret-token\n") {
		t.Fatalf("expected forge credentials, got:\n%s", stdout)
	}

	withoutCredentials := fill(true)
	if strings.Contains(string(withoutCredentials.Stdout), "forge-secret-token") {
		t.Fatalf("credential-free session leaked forge token:\n%s", withoutCredentials.Stdout)
	}
}
