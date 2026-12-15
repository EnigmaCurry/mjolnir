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

func TestSessionGitReadsGithubTokenWithoutGhBinary(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix shell credential helper test")
	}

	workerDir := t.TempDir()
	homeDir := t.TempDir()

	// Build a minimal PATH directory containing ONLY real `git` and `sh` (no `gh`),
	// reproducing a container after container-upgrade wipes the writable layer.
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

	// Put a decoy helper in HOME/.gitconfig to confirm the worker's helper outranks it.
	if err := os.WriteFile(filepath.Join(homeDir, ".gitconfig"), []byte(
		"[credential \"https://github.com\"]\n\thelper = decoy-that-must-be-cleared\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"PATH": minimalBin,
		"HOME": homeDir,
	}
	if err := ConfigureGithubCLI(workerDir, env, nil, nil, false); err != nil {
		t.Fatalf("ConfigureGithubCLI: %v", err)
	}

	// Confirm rendered gitconfig places the direct token-file helper ahead of
	// the guarded `gh auth git-credential` fallback.
	gitConfigBytes, err := os.ReadFile(filepath.Join(workerDir, "gitconfig"))
	if err != nil {
		t.Fatal(err)
	}
	gitConfigText := string(gitConfigBytes)
	tokenHelperIdx := strings.Index(gitConfigText, "username=x-access-token")
	ghFallbackIdx := strings.Index(gitConfigText, "auth git-credential")
	if tokenHelperIdx < 0 || ghFallbackIdx < 0 || tokenHelperIdx >= ghFallbackIdx {
		t.Fatalf("expected direct token helper ahead of gh fallback in gitconfig:\n%s", gitConfigText)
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

	// 1. Missing token file: exits without "gh: not found" and does not print a password.
	stdout, stderr, code := runGitCred("fill", "protocol=https\nhost=github.com\n\n")
	if strings.Contains(stderr, "gh:") || strings.Contains(stderr, "not found") {
		t.Fatalf("missing-token fill leaked gh error: code=%d stderr=%q", code, stderr)
	}
	if strings.Contains(stdout, "password=") {
		t.Fatalf("missing-token fill returned a password: %q", stdout)
	}

	// 2. Write token (trailing newline), verify both github.com and gist.github.com.
	if err := os.WriteFile(tokenPath, []byte("ghs_first_token_123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, host := range []string{"github.com", "gist.github.com"} {
		stdout, stderr, code = runGitCred("fill", "protocol=https\nhost="+host+"\n\n")
		if code != 0 {
			t.Fatalf("fill %s failed: code=%d stderr=%q", host, code, stderr)
		}
		if !strings.Contains(stdout, "username=x-access-token\n") || !strings.Contains(stdout, "password=ghs_first_token_123\n") {
			t.Fatalf("fill %s unexpected stdout:\n%s", host, stdout)
		}
	}

	// 3. Rotate token (no trailing newline) -> takes effect immediately without re-running ConfigureGithubCLI.
	if err := os.WriteFile(tokenPath, []byte("ghs_rotated_no_newline"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout, stderr, code = runGitCred("fill", "protocol=https\nhost=github.com\n\n")
	if code != 0 {
		t.Fatalf("rotated fill failed: code=%d stderr=%q", code, stderr)
	}
	if !strings.Contains(stdout, "password=ghs_rotated_no_newline\n") {
		t.Fatalf("rotated fill unexpected stdout:\n%s", stdout)
	}

	// 4. CRLF token -> trailing CR is stripped cleanly.
	if err := os.WriteFile(tokenPath, []byte("ghs_crlf_token\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout, stderr, code = runGitCred("fill", "protocol=https\nhost=github.com\n\n")
	if code != 0 {
		t.Fatalf("crlf fill failed: code=%d stderr=%q", code, stderr)
	}
	if !strings.Contains(stdout, "password=ghs_crlf_token\n") || strings.Contains(stdout, "\r") {
		t.Fatalf("crlf fill unexpected stdout: %q", stdout)
	}

	// 5. approve / reject are clean no-ops with no gh dependency.
	for _, action := range []string{"approve", "reject"} {
		_, stderr, code = runGitCred(action, "protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_crlf_token\n\n")
		if code != 0 || strings.TrimSpace(stderr) != "" {
			t.Fatalf("git credential %s failed: code=%d stderr=%q", action, code, stderr)
		}
	}

	// 6. When a real `gh` binary IS present on PATH (alongside standard POSIX utils
	// used by the wrapper preamble), the bin/gh wrapper still exports GH_TOKEN.
	fakeGhDir := t.TempDir()
	core.InstallFakeCommand(fakeGhDir, "gh", "#!/bin/sh\nprintf 'gh-seen:%s\\n' \"${GH_TOKEN-unset}\"\n")
	if dirnamePath, err := exec.LookPath("dirname"); err == nil {
		_ = os.Symlink(dirnamePath, filepath.Join(fakeGhDir, "dirname"))
	}
	ghCmd := exec.Command(filepath.Join(workerDir, "bin", "gh"), "auth", "status")
	ghEnv := make([]string, 0, len(env))
	for k, v := range env {
		if k == "PATH" {
			v = v + string(os.PathListSeparator) + fakeGhDir
		}
		ghEnv = append(ghEnv, k+"="+v)
	}
	ghCmd.Env = ghEnv
	res, err := core.RunWithInput(ghCmd, nil)
	if err != nil || !res.Status.Success() {
		t.Fatalf("gh wrapper failed when gh present: err=%v status=%v stderr=%s", err, res.Status, res.Stderr)
	}
	if strings.TrimSpace(string(res.Stdout)) != "gh-seen:ghs_crlf_token" {
		t.Fatalf("gh wrapper stdout = %q, want %q", string(res.Stdout), "gh-seen:ghs_crlf_token")
	}
}

func TestSessionGitCredentialFallbackMatrix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix shell credential helper test")
	}

	makeMinimalBin := func(t *testing.T, withGh bool) string {
		t.Helper()
		dir := t.TempDir()
		bins := []string{"git", "sh"}
		if withGh {
			bins = append(bins, "dirname", "cat")
		}
		for _, binName := range bins {
			realPath, err := exec.LookPath(binName)
			if err != nil {
				t.Fatalf("LookPath(%q): %v", binName, err)
			}
			if err := os.Symlink(realPath, filepath.Join(dir, binName)); err != nil {
				t.Fatalf("symlink %s: %v", binName, err)
			}
		}
		if withGh {
			core.InstallFakeCommand(dir, "gh", `#!/bin/sh
if [ "${1-}" = auth ] && [ "${2-}" = git-credential ]; then
    cat >/dev/null
    if [ "${3-}" = get ]; then
        printf 'username=host-gh-user\npassword=host-gh-token\n'
    fi
fi
`)
		}
		return dir
	}

	runFill := func(t *testing.T, binDir, workerDir, homeDir string, env map[string]string) (string, string, int) {
		t.Helper()
		cmd := exec.Command(filepath.Join(binDir, "git"), "credential", "fill")
		cmd.Dir = homeDir
		cmd.Env = append(runtimeRelayEnvironList(env),
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_TERMINAL_PROMPT=0",
		)
		res, err := core.RunWithInput(cmd, []byte("protocol=https\nhost=github.com\n\n"))
		if err != nil {
			t.Fatalf("git credential fill failed to spawn: %v", err)
		}
		return string(res.Stdout), string(res.Stderr), res.Status.ExitCode()
	}

	t.Run("container_token_present_no_gh", func(t *testing.T) {
		workerDir, homeDir := t.TempDir(), t.TempDir()
		binDir := makeMinimalBin(t, false)
		env := map[string]string{"PATH": binDir, "HOME": homeDir}
		if err := ConfigureGithubCLI(workerDir, env, nil, nil, false); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(workerDir, "github-token"), []byte("ghs_synced_container\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		out, stderr, code := runFill(t, binDir, workerDir, homeDir, env)
		if code != 0 || stderr != "" || !strings.Contains(out, "password=ghs_synced_container\n") {
			t.Fatalf("got code=%d out=%q stderr=%q", code, out, stderr)
		}
	})

	t.Run("bare_token_absent_host_gh_logged_in", func(t *testing.T) {
		workerDir, homeDir := t.TempDir(), t.TempDir()
		binDir := makeMinimalBin(t, true)
		env := map[string]string{"PATH": binDir, "HOME": homeDir}
		if err := ConfigureGithubCLI(workerDir, env, &homeDir, nil, false); err != nil {
			t.Fatal(err)
		}
		out, stderr, code := runFill(t, binDir, workerDir, homeDir, env)
		if code != 0 || stderr != "" || !strings.Contains(out, "username=host-gh-user\n") || !strings.Contains(out, "password=host-gh-token\n") {
			t.Fatalf("expected fallback to host gh: code=%d out=%q stderr=%q", code, out, stderr)
		}
	})

	t.Run("bare_token_absent_no_gh_same_failure_class", func(t *testing.T) {
		workerDir, homeDir := t.TempDir(), t.TempDir()
		binDir := makeMinimalBin(t, false)
		env := map[string]string{"PATH": binDir, "HOME": homeDir}
		if err := ConfigureGithubCLI(workerDir, env, &homeDir, nil, false); err != nil {
			t.Fatal(err)
		}
		out, stderr, code := runFill(t, binDir, workerDir, homeDir, env)
		if code != 128 || strings.Contains(out, "password=") || !strings.Contains(stderr, "could not read Username") {
			t.Fatalf("expected exit 128 credential failure: code=%d out=%q stderr=%q", code, out, stderr)
		}
	})

	t.Run("unreadable_token_falls_through_silently_to_host_gh", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root ignores chmod 0000")
		}
		workerDir, homeDir := t.TempDir(), t.TempDir()
		binDir := makeMinimalBin(t, true)
		env := map[string]string{"PATH": binDir, "HOME": homeDir}
		if err := ConfigureGithubCLI(workerDir, env, &homeDir, nil, false); err != nil {
			t.Fatal(err)
		}
		tokenPath := filepath.Join(workerDir, "github-token")
		if err := os.WriteFile(tokenPath, []byte("ghs_unreadable\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(tokenPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(tokenPath, 0o600) })

		out, stderr, code := runFill(t, binDir, workerDir, homeDir, env)
		if code != 0 || stderr != "" || !strings.Contains(out, "password=host-gh-token\n") {
			t.Fatalf("expected silent fallthrough to host gh: code=%d out=%q stderr=%q", code, out, stderr)
		}
	})
}
