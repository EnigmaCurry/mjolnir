package worker

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestCredentialHelperCheckHostProtocolAndEdgeCases(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix shell credential helper check")
	}

	// Include spaces and a single quote in the worker path to test gitconfig + POSIX quoting.
	base := t.TempDir()
	workerDir := filepath.Join(base, "worker dir 'quoted'")
	homeDir := filepath.Join(base, "home")
	for _, dir := range []string{workerDir, homeDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	minimalBin := t.TempDir()
	for _, binName := range []string{"git", "sh"} {
		realPath, err := exec.LookPath(binName)
		if err != nil {
			t.Fatalf("LookPath(%q): %v", binName, err)
		}
		if err := os.Symlink(realPath, filepath.Join(minimalBin, binName)); err != nil {
			t.Fatalf("symlink %s: %v", binName, err)
		}
	}

	env := map[string]string{
		"PATH": minimalBin,
		"HOME": homeDir,
	}
	if err := ConfigureGithubCLI(workerDir, env, nil, nil, false); err != nil {
		t.Fatalf("ConfigureGithubCLI: %v", err)
	}

	runGitCred := func(subcommand, input string) (string, string, int) {
		t.Helper()
		cmd := exec.Command(filepath.Join(minimalBin, "git"), "credential", subcommand)
		cmd.Dir = homeDir
		cmd.Env = append(runtimeRelayEnvironList(env),
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_TERMINAL_PROMPT=0",
		)
		res, err := core.RunWithInput(cmd, []byte(input))
		if err != nil {
			t.Fatalf("git credential %s failed to spawn: %v", subcommand, err)
		}
		return string(res.Stdout), string(res.Stderr), res.Status.ExitCode()
	}

	tokenPath := filepath.Join(workerDir, "github-token")

	// 1. Shell metacharacters in token must be returned verbatim without expansion or stderr leak.
	metaToken := `ghs_meta$HOME$(id)` + "`uname`" + `\'\"end`
	if err := os.WriteFile(tokenPath, []byte(metaToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout, stderr, code := runGitCred("fill", "protocol=https\nhost=github.com\n\n")
	if code != 0 || stderr != "" {
		t.Fatalf("meta token fill failed: code=%d stderr=%q", code, stderr)
	}
	if !strings.Contains(stdout, "username=x-access-token\n") || !strings.Contains(stdout, "password="+metaToken+"\n") {
		t.Fatalf("meta token fill stdout = %q, want password=%q", stdout, metaToken)
	}

	// 2. Host & protocol scoping: MUST NOT answer for http, non-default port, lookalike hosts, or other hosts.
	deniedInputs := []struct {
		name  string
		input string
	}{
		{"http_github", "protocol=http\nhost=github.com\n\n"},
		{"http_gist", "protocol=http\nhost=gist.github.com\n\n"},
		{"https_github_port", "protocol=https\nhost=github.com:8443\n\n"},
		{"suffix_lookalike", "protocol=https\nhost=github.com.evil.example\n\n"},
		{"path_lookalike", "protocol=https\nhost=evil.example\npath=github.com/org/repo.git\n\n"},
		{"subdomain_lookalike", "protocol=https\nhost=sub.github.com\n\n"},
		{"other_host", "protocol=https\nhost=gitlab.com\n\n"},
	}
	for _, tc := range deniedInputs {
		t.Run("deny_"+tc.name, func(t *testing.T) {
			out, errOut, _ := runGitCred("fill", tc.input)
			if strings.Contains(out, metaToken) || strings.Contains(errOut, metaToken) || strings.Contains(out, "password=") {
				t.Fatalf("%s leaked credentials: stdout=%q stderr=%q", tc.name, out, errOut)
			}
		})
	}

	// 3. Empty, newline-only, and CRLF-only token files must not emit password=.
	for _, tc := range []struct {
		name    string
		content string
	}{
		{"empty", ""},
		{"lf_only", "\n"},
		{"crlf_only", "\r\n"},
	} {
		t.Run("blank_"+tc.name, func(t *testing.T) {
			if err := os.WriteFile(tokenPath, []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}
			out, errOut, _ := runGitCred("fill", "protocol=https\nhost=github.com\n\n")
			if strings.Contains(out, "password=") || strings.Contains(errOut, "gh:") {
				t.Fatalf("blank %s unexpected output: stdout=%q stderr=%q", tc.name, out, errOut)
			}
		})
	}

	// 4. store (approve) and erase (reject) must exit 0 cleanly and never print the token.
	if err := os.WriteFile(tokenPath, []byte(metaToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"approve", "reject"} {
		out, errOut, code := runGitCred(op, "protocol=https\nhost=github.com\nusername=x-access-token\npassword="+metaToken+"\n\n")
		if code != 0 || out != "" || errOut != "" {
			t.Fatalf("git credential %s failed: code=%d stdout=%q stderr=%q", op, code, out, errOut)
		}
	}
}

// Reproducer for D1 (#191 A): on bare/ssh-bare targets where no controller
// github-token file is present and the host has `gh auth login`, clearing the
// host's credential helper without falling back to `bin/gh auth git-credential`
// breaks HTTPS GitHub auth that worked on 1499aba66.
func TestCredentialHelperCheckFallsBackToHostGhWhenTokenAbsent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix shell credential helper check")
	}

	workerDir := t.TempDir()
	homeDir := t.TempDir()
	fakeHostBin := t.TempDir()
	core.InstallFakeCommand(fakeHostBin, "gh", `#!/bin/sh
if [ "${1-}" = auth ] && [ "${2-}" = git-credential ]; then
    cat >/dev/null
    if [ "${3-}" = get ]; then
        printf 'username=host-user\npassword=host-gh-login-token\n'
    fi
fi
`)

	env := map[string]string{
		"PATH": fakeHostBin + string(os.PathListSeparator) + os.Getenv("PATH"),
		"HOME": homeDir,
	}
	if err := ConfigureGithubCLI(workerDir, env, &homeDir, nil, false); err != nil {
		t.Fatalf("ConfigureGithubCLI: %v", err)
	}
	// Ensure no synced github-token file exists (bare/ssh-bare target relying on host `gh auth login`).
	if err := core.RemoveGithubToken(filepath.Join(workerDir, "github-token")); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("git", "credential", "fill")
	cmd.Dir = homeDir
	cmd.Env = append(runtimeRelayEnvironList(env),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
	)
	res, err := core.RunWithInput(cmd, []byte("protocol=https\nhost=github.com\n\n"))
	if err != nil {
		t.Fatalf("git credential fill failed to spawn: %v", err)
	}
	if !res.Status.Success() || !strings.Contains(string(res.Stdout), "password=host-gh-login-token\n") {
		t.Fatalf("without github-token, expected fallback to host gh auth git-credential: code=%d stdout=%q stderr=%q",
			res.Status.ExitCode(), string(res.Stdout), string(res.Stderr))
	}
}

// Reproducer for D1b (#191 A): an unreadable github-token file should not emit
// shell permission-denied errors on stderr.
func TestCredentialHelperCheckUnreadableTokenSilentStderr(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("Unix non-root unreadable file check")
	}

	workerDir := t.TempDir()
	homeDir := t.TempDir()
	minimalBin := t.TempDir()
	for _, binName := range []string{"git", "sh"} {
		realPath, err := exec.LookPath(binName)
		if err != nil {
			t.Fatalf("LookPath(%q): %v", binName, err)
		}
		if err := os.Symlink(realPath, filepath.Join(minimalBin, binName)); err != nil {
			t.Fatalf("symlink %s: %v", binName, err)
		}
	}

	env := map[string]string{
		"PATH": minimalBin,
		"HOME": homeDir,
	}
	if err := ConfigureGithubCLI(workerDir, env, nil, nil, false); err != nil {
		t.Fatalf("ConfigureGithubCLI: %v", err)
	}
	tokenPath := filepath.Join(workerDir, "github-token")
	if err := os.WriteFile(tokenPath, []byte("ghs_unreadable_secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(tokenPath, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(tokenPath, 0o600) })

	cmd := exec.Command(filepath.Join(minimalBin, "git"), "credential", "fill")
	cmd.Dir = homeDir
	cmd.Env = append(runtimeRelayEnvironList(env),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
	)
	res, err := core.RunWithInput(cmd, []byte("protocol=https\nhost=github.com\n\n"))
	if err != nil {
		t.Fatalf("git credential fill failed to spawn: %v", err)
	}
	stderr := string(res.Stderr)
	if strings.Contains(stderr, "ghs_unreadable_secret") || strings.Contains(strings.ToLower(stderr), "permission denied") || strings.Contains(strings.ToLower(stderr), "cannot open") {
		t.Fatalf("unreadable token leaked shell error to stderr: stderr=%q", stderr)
	}
}
