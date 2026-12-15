package checkpoint

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestRestoreRemoteWorkspaceConfigurationFiltersContainerSSHPushURLs(t *testing.T) {
	initRepo := func(t *testing.T) (string, string) {
		t.Helper()
		dir := t.TempDir()
		run := func(args ...string) string {
			t.Helper()
			cmd := exec.Command("git", args...)
			cmd.Dir = dir
			cmd.Env = append(os.Environ(),
				"GIT_AUTHOR_NAME=Test",
				"GIT_AUTHOR_EMAIL=test@example.com",
				"GIT_COMMITTER_NAME=Test",
				"GIT_COMMITTER_EMAIL=test@example.com",
			)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
			return strings.TrimSpace(string(out))
		}
		run("init", "-q", "-b", "main")
		if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hi\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		run("add", "README.md")
		run("commit", "-q", "-m", "initial")
		base := run("rev-parse", "HEAD")
		run("remote", "add", "origin", "https://github.com/EnigmaCurry/ratchet.git")
		return dir, base
	}

	readPushURLs := func(t *testing.T, dir string) []string {
		t.Helper()
		cmd := exec.Command("git", "config", "--local", "--get-all", "remote.origin.pushurl")
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
				return nil
			}
			t.Fatalf("git config --get-all remote.origin.pushurl: %v\n%s", err, out)
		}
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if len(lines) == 1 && lines[0] == "" {
			return nil
		}
		return lines
	}

	const (
		httpsOrigin   = "https://github.com/EnigmaCurry/ratchet.git"
		sshDeployPush = "git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git"
		httpsUserPush = "https://mirror.example.com/EnigmaCurry/ratchet.git"
		helperPush    = "gcrypt::/srv/git/ratchet.git"
	)

	t.Run("container_target_drops_ssh_keeps_https_and_helper", func(t *testing.T) {
		repo, base := initRepo(t)
		meta := core.RepositoryMetadata{
			RemoteWorkspace: true,
			Origin:          httpsOrigin,
			BaseCommit:      base,
			PushURLs:        []string{sshDeployPush, httpsUserPush, helperPush},
		}
		if err := restoreRemoteWorkspaceConfiguration(SystemGit{}, repo, &meta, true); err != nil {
			t.Fatalf("restoreRemoteWorkspaceConfiguration(container=true): %v", err)
		}
		got := readPushURLs(t, repo)
		want := []string{httpsUserPush, helperPush}
		if !slices.Equal(got, want) {
			t.Fatalf("pushurls = %q, want %q", got, want)
		}
	})

	t.Run("container_target_ssh_only_falls_back_to_origin", func(t *testing.T) {
		repo, base := initRepo(t)
		meta := core.RepositoryMetadata{
			RemoteWorkspace: true,
			Origin:          httpsOrigin,
			BaseCommit:      base,
			PushURLs:        []string{sshDeployPush},
		}
		if err := restoreRemoteWorkspaceConfiguration(SystemGit{}, repo, &meta, true); err != nil {
			t.Fatalf("restoreRemoteWorkspaceConfiguration(container=true, ssh-only): %v", err)
		}
		if got := readPushURLs(t, repo); len(got) != 0 {
			t.Fatalf("pushurls = %q, want empty (fallback to origin)", got)
		}
	})

	t.Run("non_container_target_preserves_ssh_pushurl", func(t *testing.T) {
		repo, base := initRepo(t)
		meta := core.RepositoryMetadata{
			RemoteWorkspace: true,
			Origin:          httpsOrigin,
			BaseCommit:      base,
			PushURLs:        []string{sshDeployPush, httpsUserPush},
		}
		if err := restoreRemoteWorkspaceConfiguration(SystemGit{}, repo, &meta, false); err != nil {
			t.Fatalf("restoreRemoteWorkspaceConfiguration(container=false): %v", err)
		}
		got := readPushURLs(t, repo)
		want := []string{sshDeployPush, httpsUserPush}
		if !slices.Equal(got, want) {
			t.Fatalf("pushurls = %q, want %q", got, want)
		}
	})
}
