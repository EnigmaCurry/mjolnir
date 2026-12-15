package core

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestIsSSHGitRemoteURLCheckOddInputs(t *testing.T) {
	cases := []struct {
		url  string
		want bool
	}{
		// Credentials in HTTPS / SSH URLs
		{"https://user:pass@github.com/org/repo.git", false},
		{"http://user:pass@forge.internal:3000/org/repo.git", false},
		{"ssh://user:pass@example.com:2222/org/repo.git", true},
		// SCP-like with numeric path segment & IPv6 literals
		{"git@github.com:22/org/repo.git", true},
		{"[2001:db8::1]:org/repo.git", true},
		{"git@[::1]:org/repo.git", true},
		{"user@[::1]/org/repo.git", false},
		// file:// vs local paths vs Windows drives
		{"file:///srv/git/repo.git", false},
		{`C:\Users\dev\repo`, false},
		{"C:/Users/dev/repo", false},
		{"git://host.example:9418/org/repo.git", false},
	}
	for _, tc := range cases {
		if got := IsSSHGitRemoteURL(tc.url); got != tc.want {
			t.Errorf("IsSSHGitRemoteURL(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

// Reproducer for D2 (#191 B): Git remote-helper transports (`<helper>::<address>`
// without `://`, such as `gcrypt::/srv/repo`, `hg::/srv/repo`, `ext::...`, `fd::0`)
// are not SSH URLs and must not be classified as SSH.
func TestIsSSHGitRemoteURLCheckRejectsRemoteHelperTransports(t *testing.T) {
	cases := []string{
		"gcrypt::/srv/git/repo.git",
		"hg::/srv/hg/repo",
		"ext::echo hi",
		"fd::0",
	}
	for _, url := range cases {
		if got := IsSSHGitRemoteURL(url); got {
			t.Errorf("IsSSHGitRemoteURL(%q) = true, want false (Git remote-helper transport, not SSH)", url)
		}
	}
}

// Real-git verification: when FilterContainerPushURLs drops all SSH push URLs
// (returning nil), cloning without remote.origin.pushurl causes `git push` to
// fall back to the fetch URL, while the host checkout's pushurl stays intact.
func TestFilterContainerPushURLsRealGitFallbackAndHostCheckoutUntouched(t *testing.T) {
	tmp := t.TempDir()
	bareDir := filepath.Join(tmp, "origin.git")
	hostDir := filepath.Join(tmp, "host-checkout")
	containerDir := filepath.Join(tmp, "container-checkout")

	runGit := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
			"GIT_TERMINAL_PROMPT=0",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, out)
		}
		return strings.TrimSpace(string(out))
	}

	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(bareDir, "init", "--bare", "-q", "-b", "main")

	if err := os.MkdirAll(hostDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(hostDir, "init", "-q", "-b", "main")
	runGit(hostDir, "remote", "add", "origin", "file://"+filepath.ToSlash(bareDir))
	const hostDeployPush = "git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git"
	runGit(hostDir, "remote", "set-url", "--push", "origin", hostDeployPush)
	if err := os.WriteFile(filepath.Join(hostDir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(hostDir, "add", "README.md")
	runGit(hostDir, "commit", "-q", "-m", "initial")
	// Seed bare origin directly without touching hostDir's pushurl.
	runGit(hostDir, "push", "-q", "file://"+filepath.ToSlash(bareDir), "main:main")

	// Simulate reading host pushurl and filtering for an HTTPS-fetch container checkout.
	hostPushURLs := []string{runGit(hostDir, "config", "--local", "--get-all", "remote.origin.pushurl")}
	if filtered := FilterContainerPushURLs("https://github.com/EnigmaCurry/ratchet.git", hostPushURLs); len(filtered) != 0 {
		t.Fatalf("FilterContainerPushURLs = %v, want nil", filtered)
	}

	// Clone container checkout with no --config remote.origin.pushurl (exact ProvisionPlan result when filtered is nil).
	bareURL := "file://" + filepath.ToSlash(bareDir)
	runGit(tmp, "clone", "-q", bareURL, containerDir)
	if got := runGit(containerDir, "remote", "get-url", "--push", "origin"); got != bareURL {
		t.Fatalf("container push URL = %q, want fallback to fetch URL %q", got, bareURL)
	}
	if err := os.WriteFile(filepath.Join(containerDir, "from-container.txt"), []byte("pushed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(containerDir, "add", "from-container.txt")
	runGit(containerDir, "commit", "-q", "-m", "container commit")
	runGit(containerDir, "push", "-q", "origin", "main")

	// Confirm the host checkout's configured SSH pushurl was never modified.
	if got := runGit(hostDir, "config", "--local", "--get-all", "remote.origin.pushurl"); got != hostDeployPush {
		t.Fatalf("host checkout pushurl was mutated: got %q, want %q", got, hostDeployPush)
	}
}
