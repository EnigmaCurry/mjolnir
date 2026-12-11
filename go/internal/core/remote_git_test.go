// Port of the tests in mj-core/src/remote_git.rs.

package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestDisplayNetworkURLNormalizesGithubAndKeepsAlternateRoutes(t *testing.T) {
	for _, input := range []string{
		"git@github.com:BrokkAi/mjolnir.git",
		"git@github.com:BrokkAi/mjolnir",
		"github.com:BrokkAi/mjolnir.git",
		"ssh://git@github.com/BrokkAi/mjolnir",
		"https://github.com/BrokkAi/mjolnir",
		"https://GITHUB.COM/BrokkAi/mjolnir/",
		"http://github.com/BrokkAi/mjolnir",
		"https://user:token@github.com/BrokkAi/mjolnir",
	} {
		if got := DisplayNetworkURL(input); got != "https://github.com/BrokkAi/mjolnir.git" {
			t.Errorf("%s: %q", input, got)
		}
	}
	got := DisplayNetworkURLs([]string{
		"git@github.com:BrokkAi/mjolnir.git",
		"https://github.com/BrokkAi/mjolnir",
		"https://user:token@github.com/BrokkAi/mjolnir/",
		"ssh://git@ssh.github.com:443/BrokkAi/mjolnir.git",
		"ssh://git@github.com:22/BrokkAi/mjolnir.git",
		"https://user:secret@git.example/repo",
	})
	want := []string{
		"https://github.com/BrokkAi/mjolnir.git",
		"ssh://ssh.github.com:443/BrokkAi/mjolnir.git",
		"ssh://github.com:22/BrokkAi/mjolnir.git",
		"https://git.example/repo",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("display = %q", got)
	}
}

func TestGithubShorthandExpandsToHTTPS(t *testing.T) {
	github := "BrokkAi/hel"
	repository := ProjectRepository{ID: "repo", Github: &github, Destination: "repo"}
	source, err := ResolveRepository(&repository, ProcessExecutor{})
	if err != nil {
		t.Fatal(err)
	}
	if source.FetchURL != "https://github.com/BrokkAi/hel.git" {
		t.Fatalf("fetch URL = %q", source.FetchURL)
	}
	if !slices.Equal(source.PushURLs, []string{"https://github.com/BrokkAi/hel.git"}) {
		t.Fatalf("push URLs = %q", source.PushURLs)
	}
}

// Hard-won: a2e8bd8e9: a GitHub token was withheld from a URL whose path the parser rejects.
func TestGithubHTTPSHostsAreRecognizedWhateverThePath(t *testing.T) {
	for _, url := range []string{
		"https://github.com/o/r",
		"https://github.com/acme/%72epo.git",
		"https://GITHUB.com/o/r",
		"https://github.com:443/o/r",
	} {
		if !IsGithubHTTPSURL(url) {
			t.Errorf("rejected %s", url)
		}
	}
	// The token goes only to GitHub's web host, over https, on its port.
	for _, url := range []string{
		"http://github.com/o/r",
		"https://github.com:444/o/r",
		"https://gist.github.com/o/r",
		"https://github.example.com/o/r",
		"https://notgithub.com/o/r",
		"https://github.com.example.com/o/r",
		"git@github.com:o/r.git",
		"ssh://git@github.com/o/r.git",
		"o/r",
	} {
		if IsGithubHTTPSURL(url) {
			t.Errorf("accepted %s", url)
		}
	}
}

func TestGithubRemoteParserSeparatesRealRemotesFromRelativePathsAndOtherHosts(t *testing.T) {
	// (input, result with shorthand allowed, whether only shorthand makes it
	// GitHub). Results read `owner/repo spelling host port`.
	table := []struct {
		input         string
		allowed       string
		shorthandOnly bool
	}{
		{"owner/repo", "owner/repo Shorthand GithubCom None", true},
		{"owner/repo.git", "owner/repo Shorthand GithubCom None", true},
		{"mirror/repo.git", "mirror/repo Shorthand GithubCom None", true},
		{"https://github.com/o/r", "o/r Https GithubCom None", false},
		{"https://github.com/o/r.git", "o/r Https GithubCom None", false},
		{"https://github.com/o/r/", "o/r Https GithubCom None", false},
		{"https://github.com/o/r/extra", "", false},
		{"http://github.com/o/r", "o/r Http GithubCom None", false},
		{"https://user:pass@github.com/o/r.git", "o/r Https GithubCom None", false},
		{"https://github.com:443/o/r", "o/r Https GithubCom None", false},
		{"https://github.com:444/o/r", "", false},
		{"http://github.com:443/o/r", "", false},
		{"git@github.com:o/r.git", "o/r Scp GithubCom None", false},
		{"github.com:o/r.git", "o/r Scp GithubCom None", false},
		{"ssh://git@github.com/o/r.git", "o/r Ssh GithubCom None", false},
		{"ssh://github.com/o/r.git", "o/r Ssh GithubCom None", false},
		{"ssh://git@github.com:22/o/r.git", "o/r Ssh GithubCom Some(22)", false},
		{"ssh://git@github.com:443/o/r.git", "", false},
		{"ssh://git@ssh.github.com:443/o/r.git", "o/r Ssh SshGithubCom Some(443)", false},
		{"ssh://ssh.github.com:443/o/r.git", "o/r Ssh SshGithubCom Some(443)", false},
		{"ssh://git@ssh.github.com/o/r", "", false},
		{"git@GitHub.com:O/R.git", "O/R Scp GithubCom None", false},
		{"https://GITHUB.com/O/R", "O/R Https GithubCom None", false},
		{"  git@github.com:o/r.git\n", "o/r Scp GithubCom None", false},
		{"./o/r", "", false},
		{"/o/r", "", false},
		{"https://github.com/o/r?x=1", "", false},
		{"https://github.com/o/r#readme", "", false},
		{"https://gist.github.com/o/r", "", false},
		{"https://github.example.com/o/r", "", false},
		{"https://notgithub.com/o/r", "", false},
		{"git@gitlab.com:o/r", "", false},
		{"git@ssh.github.com:o/r", "o/r Scp SshGithubCom None", false},
		{"alice@github.com:o/r", "", false},
		{"ssh://alice@github.com/o/r", "", false},
		{"git://github.com/o/r", "o/r Git GithubCom None", false},
		{"git://github.com:9418/o/r", "", false},
		{"git://gitlab.com/o/r", "", false},
		{"acme/widget/child", "", false},
		{"-o/r", "", false},
		{"o/r$", "", false},
	}
	describe := func(remote *GithubRemote) string {
		if remote == nil {
			return ""
		}
		port := "None"
		if remote.Port != nil {
			port = fmt.Sprintf("Some(%d)", *remote.Port)
		}
		return fmt.Sprintf("%s/%s %v %v %s", remote.Owner, remote.Repository, remote.Spelling, remote.Host, port)
	}
	for _, row := range table {
		if got := describe(ParseGithubRemote(row.input, ShorthandAllowed)); got != row.allowed {
			t.Errorf("%q with shorthand allowed = %q, want %q", row.input, got, row.allowed)
		}
		want := row.allowed
		if row.shorthandOnly {
			want = ""
		}
		if got := describe(ParseGithubRemote(row.input, ShorthandRejected)); got != want {
			t.Errorf("%q with shorthand rejected = %q, want %q", row.input, got, want)
		}
	}
}

func TestDefaultBranchRequiresSymbolicHeadAndCommit(t *testing.T) {
	output := CommandOutput{
		Status: 0,
		Stdout: []byte("ref: refs/heads/main\tHEAD\n0123456789012345678901234567890123456789\tHEAD\n"),
	}
	branch, err := parseDefaultBranch(&output)
	if err != nil || branch != "main" {
		t.Fatalf("branch = %q, %v", branch, err)
	}
	missingCommit := CommandOutput{Status: 0, Stdout: []byte("ref: refs/heads/main\tHEAD\n")}
	if _, err := parseDefaultBranch(&missingCommit); err == nil {
		t.Fatal("accepted a HEAD without a commit")
	}
}

func TestNetworkURLValidationRejectsLocalAndHelperEndpoints(t *testing.T) {
	for _, url := range []string{
		".",
		"./repo",
		"/tmp/repo",
		"file:/tmp/repo",
		"file:///tmp/repo",
		"ssh:/example/repo.git",
		"ext::foo",
		"helper::foo",
	} {
		if ValidateNetworkURL(url) == nil {
			t.Errorf("accepted %s", url)
		}
	}
	for _, url := range []string{
		"https://github.com/BrokkAi/hel.git",
		"ssh://git@example.com/repo.git",
		"git://example.com/repo.git",
		"git@example.com:org/repo.git",
		"git@example.com:path@[::1]:repo.git",
	} {
		if err := ValidateNetworkURL(url); err != nil {
			t.Errorf("rejected %s: %v", url, err)
		}
		if IsHostOnlyGitSource(url) {
			t.Errorf("classified %s as host-only", url)
		}
	}
	for _, url := range []string{
		"git://127.192.1.9/repo.git",
		"ssh://git@[::1]/repo.git",
		"git@LOCALHOST:repo.git",
	} {
		if err := ValidateNetworkURL(url); err != nil {
			t.Errorf("rejected %s: %v", url, err)
		}
		if !IsHostOnlyGitSource(url) {
			t.Errorf("missed host-only source %s", url)
		}
	}
	for _, url := range []string{"file:///tmp/repo", "relative/repo", `C:\git\repo`} {
		if ValidateNetworkURL(url) == nil {
			t.Errorf("accepted %s", url)
		}
		if !IsHostOnlyGitSource(url) {
			t.Errorf("missed host-only source %s", url)
		}
	}
}

func TestDisplayURLRemovesUserinfo(t *testing.T) {
	if got := DisplayURL("https://user:secret@example.com/repo.git"); got != "https://example.com/repo.git" {
		t.Fatalf("display = %q", got)
	}
	if got := DisplayURL("git@github.com:org/repo.git"); got != "github.com:org/repo.git" {
		t.Fatalf("display = %q", got)
	}
}

// fork: Tests for TokenCredentialFor, TokenCredentialCloneConfig, and SessionCredentialGitconfig.
func TestTokenCredentialIsOfferedOnlyToURLsItsEntryCovers(t *testing.T) {
	creds := []TokenCredential{
		{URL: "http://192.0.2.10:3000/", Username: "git", Token: "root-token"},
		{URL: "https://git.example.com/", Username: "git", Token: "host-token"},
		{URL: "https://git.example.com/team/", Username: "bot", Token: "team-token"},
	}

	match := func(raw string) string {
		cred := TokenCredentialFor(creds, raw)
		if cred == nil {
			return ""
		}
		return cred.Token
	}

	if got := match("http://192.0.2.10:3000/me/app.git"); got != "root-token" {
		t.Fatalf("got %q, want root-token", got)
	}
	if got := match("https://GIT.EXAMPLE.COM:443/other/repo.git"); got != "host-token" {
		t.Fatalf("got %q, want host-token", got)
	}
	if got := match("https://git.example.com/team/repo.git"); got != "team-token" {
		t.Fatalf("longest matching prefix must win: got %q, want team-token", got)
	}
	// Whole-segment boundary: /team2 must NOT match /team/.
	if got := match("https://git.example.com/team2/repo.git"); got != "host-token" {
		t.Fatalf("whole-segment boundary violated: got %q, want host-token", got)
	}
	// Wrong scheme, wrong port, wrong host, and SSH remotes get nothing.
	for _, uncovered := range []string{
		"https://192.0.2.10:3000/me/app.git",
		"http://192.0.2.10:3001/me/app.git",
		"http://git.example.com/team/repo.git",
		"ssh://git@git.example.com/team/repo.git",
		"git@git.example.com:team/repo.git",
	} {
		if got := match(uncovered); got != "" {
			t.Fatalf("uncovered URL %q matched %q", uncovered, got)
		}
	}
}

func TestGitAnswersForgeCredentialsFromSessionFileAndCloneConfig(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix only")
	}
	directory := t.TempDir()
	tokenFile := filepath.Join(directory, "token-0")
	if err := os.WriteFile(tokenFile, []byte("forge-session-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	configText, err := SessionCredentialGitconfig([]SessionGitCredentialFile{
		{URL: "http://192.0.2.10:3000/", Username: "bot", TokenFile: tokenFile},
	})
	if err != nil {
		t.Fatal(err)
	}
	configFile := filepath.Join(directory, "config")
	if err := os.WriteFile(configFile, []byte(configText), 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("git", "credential", "fill")
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + directory,
		"GIT_CONFIG_GLOBAL=" + configFile,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
	}
	res, err := RunWithInput(cmd, []byte("protocol=http\nhost=192.0.2.10:3000\npath=me/repo.git\n\n"))
	if err != nil || !res.Status.Success() {
		t.Fatalf("session file credential fill failed: err=%v status=%v stderr=%s", err, res.Status, res.Stderr)
	}
	if !strings.Contains(string(res.Stdout), "username=bot\n") || !strings.Contains(string(res.Stdout), "password=forge-session-secret\n") {
		t.Fatalf("unexpected stdout:\n%s", res.Stdout)
	}

	// One-shot clone config reads token from MJ_GIT_TOKEN.
	cloneArgs := append(TokenCredentialCloneConfig("http://192.0.2.10:3000/", "git"), "credential", "fill")
	cloneCmd := exec.Command("git", cloneArgs...)
	cloneCmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + directory,
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
		GitTokenEnv + "=clone-only-secret",
	}
	cloneRes, err := RunWithInput(cloneCmd, []byte("protocol=http\nhost=192.0.2.10:3000\npath=me/repo.git\n\n"))
	if err != nil || !cloneRes.Status.Success() {
		t.Fatalf("clone config credential fill failed: err=%v status=%v stderr=%s", err, cloneRes.Status, cloneRes.Stderr)
	}
	if !strings.Contains(string(cloneRes.Stdout), "username=git\n") || !strings.Contains(string(cloneRes.Stdout), "password=clone-only-secret\n") {
		t.Fatalf("unexpected clone stdout:\n%s", cloneRes.Stdout)
	}
}

func TestTokenCredentialRedactsInFormatJSONAndSlog(t *testing.T) {
	const secret = "super-secret-forge-token-999"
	cred := TokenCredential{
		URL:      "https://forge.example/",
		Username: "git",
		Token:    secret,
	}
	for _, rendered := range []string{
		cred.String(),
		cred.GoString(),
		fmt.Sprintf("%s", cred),
		fmt.Sprintf("%v", cred),
		fmt.Sprintf("%+v", cred),
		fmt.Sprintf("%#v", cred),
	} {
		if strings.Contains(rendered, secret) {
			t.Fatalf("format leaked secret: %q", rendered)
		}
		if !strings.Contains(rendered, "<redacted>") {
			t.Fatalf("format missing <redacted>: %q", rendered)
		}
	}

	rawJSON, err := json.Marshal(cred)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	if strings.Contains(string(rawJSON), secret) {
		t.Fatalf("json.Marshal leaked secret: %s", rawJSON)
	}
	var decoded map[string]string
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatalf("json.Unmarshal: %v", err)
	}
	if decoded["token"] != "<redacted>" {
		t.Fatalf("json.Marshal token = %q, want <redacted> (raw: %s)", decoded["token"], rawJSON)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("credential check", "cred", cred)
	if strings.Contains(logBuf.String(), secret) {
		t.Fatalf("slog leaked secret: %s", logBuf.String())
	}
	var logEntry map[string]any
	if err := json.Unmarshal(logBuf.Bytes(), &logEntry); err != nil {
		t.Fatalf("unmarshal slog JSON: %v", err)
	}
	if credStr, ok := logEntry["cred"].(string); !ok || !strings.Contains(credStr, "<redacted>") {
		t.Fatalf("slog cred = %#v, want redacted string", logEntry["cred"])
	}
}
