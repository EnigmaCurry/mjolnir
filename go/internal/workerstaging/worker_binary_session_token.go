// Port of mj-worker-staging/src/worker_binary/session_token.rs.

// The session GitHub token a person configured for their sessions: reading
// it on the controller's machine and installing it beside a worker.

package workerstaging

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/targets"
)

// ConfiguredSessionGithubToken reads the controller-side override afresh;
// missing is an error when configured. False when none is configured.
func ConfiguredSessionGithubToken(github *core.GithubConfig) (string, bool, error) {
	if github.SessionTokenPath == nil {
		return "", false, nil
	}
	path, err := core.ExpandLocal(*github.SessionTokenPath)
	if err != nil {
		return "", false, fmt.Errorf("resolve [github] session_token_path: %w", err)
	}
	read := func() (string, error) {
		info, err := os.Stat(path)
		if err != nil {
			return "", rustIOError(err)
		}
		if !info.Mode().IsRegular() {
			return "", errors.New("session token must be a regular file")
		}
		file, err := os.Open(path)
		if err != nil {
			return "", rustIOError(err)
		}
		defer file.Close() //nolint:errcheck // read-only handle
		bytes, err := io.ReadAll(io.LimitReader(file, core.MaxGithubTokenBytes+1))
		if err != nil {
			return "", rustIOError(err)
		}
		return core.ValidateGithubToken(bytes)
	}
	token, err := read()
	if err != nil {
		return "", false, fmt.Errorf("read [github] session_token_path %s: %w", path, err)
	}
	return token, true, nil
}

// sessionGithubTokenInstallScript is the INSTALL script of
// InstallConfiguredSessionGithubToken.
const sessionGithubTokenInstallScript = `set -eu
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
`

// InstallConfiguredSessionGithubToken refreshes the override before a
// worker starts, including retained workers. Lifecycle ownership excludes
// periodic reconciliation while this runs.
func InstallConfiguredSessionGithubToken(github *core.GithubConfig, executor core.CommandExecutor, locator *core.TargetsTargetLocator, workerRoot string) error {
	token, ok, err := ConfiguredSessionGithubToken(github)
	if err != nil || !ok {
		return err
	}
	return WriteSessionGithubToken(token, executor, locator, workerRoot)
}

// WriteSessionGithubToken writes a GitHub token beside a worker whose root
// must already exist. The caller owns where the token came from; a retained
// session with no live actor still receives a renewed App token this way.
func WriteSessionGithubToken(token string, executor core.CommandExecutor, locator *core.TargetsTargetLocator, workerRoot string) error {
	// A token is a few bytes and a session waits on it, so it must not queue
	// behind bulk transfers to the same target.
	command := core.LocatorCommand(core.SshTrafficClassControl, locator, []string{
		"sh", "-c", sessionGithubTokenInstallScript, "mj-session-github-token", workerRoot,
	}).WithPurpose("install configured session GitHub token").
		WithSensitiveStdin([]byte(token + "\n"))
	_, err := targets.ExecuteChecked(executor, command)
	return err
}

// fork: sessionGitCredentialsInstallScript installs token-<n> files and
// git-credentials/config beside a session's worker (or removes the directory
// when count is 0). Tokens travel only on stdin.
const sessionGitCredentialsInstallScript = `set -eu
umask 077
temporary=''
trap 'rm -f -- "$temporary"' EXIT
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
chmod -- 700 "$dir"
i=0
while [ "$i" -lt "$count" ]; do
    IFS= read -r token || { echo 'a session Git token is missing' >&2; exit 1; }
    temporary=$(mktemp "$dir/token-$i.XXXXXXXX")
    printf '%s\n' "$token" > "$temporary"
    mv -f -- "$temporary" "$dir/token-$i"
    temporary=''
    i=$((i + 1))
done
temporary=$(mktemp "$dir/config.XXXXXXXX")
printf '%s' "$config" > "$temporary"
mv -f -- "$temporary" "$dir/config"
temporary=''
for file in "$dir"/token-*; do
    [ -e "$file" ] || continue
    number=${file##*/token-}
    case $number in
        ''|*[!0-9]*) rm -f -- "$file" ;;
        *) [ "$number" -lt "$count" ] || rm -f -- "$file" ;;
    esac
done
`

// fork: InstallSessionGitCredentials installs a session's forge credentials
// beside its worker (whose root must already exist): `git-credentials/token-<n>`
// (each replaced atomically) and then `git-credentials/config`, which the
// worker includes in the session's Git configuration. An empty list removes
// the directory, for a credential-free session or when none are configured.
func InstallSessionGitCredentials(credentials []core.TokenCredential, executor core.CommandExecutor, locator *core.TargetsTargetLocator, workerRoot string) error {
	if !strings.HasPrefix(workerRoot, "/") {
		// fork: AWS EC2 targets use a relative worker root (.local/share/hel/workers/<id>),
		// which cannot be embedded as an absolute token path in git-credentials/config.
		if locator != nil && locator.Kind == core.TargetsTargetLocatorAwsEc2 {
			if len(credentials) == 0 {
				return nil
			}
			return fmt.Errorf(
				"[[git.credentials]] is not supported on AWS EC2 targets (relative worker root %q); use a container target or pass --no-github-credentials",
				workerRoot,
			)
		}
		return fmt.Errorf("session worker root %s is not an absolute path", workerRoot)
	}
	directory := strings.TrimRight(workerRoot, "/") + "/" + core.SessionGitCredentialsDirectory
	entries := make([]core.SessionGitCredentialFile, len(credentials))
	var input []byte
	for index, credential := range credentials {
		entries[index] = core.SessionGitCredentialFile{
			URL:       credential.URL,
			Username:  credential.Username,
			TokenFile: fmt.Sprintf("%s/token-%d", directory, index),
		}
		input = append(input, credential.Token...)
		input = append(input, '\n')
	}
	config, err := core.SessionCredentialGitconfig(entries)
	if err != nil {
		return err
	}
	command := core.LocatorCommand(core.SshTrafficClassControl, locator, []string{
		"sh", "-c", sessionGitCredentialsInstallScript, "mj-session-git-credentials",
		workerRoot, strconv.Itoa(len(credentials)), config,
	}).WithPurpose("install session Git forge credentials").
		WithSensitiveStdin(input)
	_, err = targets.ExecuteChecked(executor, command)
	return err
}

// fork: ReceivesSessionGitCredentials reports whether a target gets forge
// credentials from Mjolnir. Bare targets (this machine, or a host over SSH
// without a container) use that host's own Git configuration instead, as they
// do for GitHub. Windows targets also have no git credential helper.
func ReceivesSessionGitCredentials(locator *core.TargetsTargetLocator) bool {
	if WindowsHost(locator) != nil {
		return false
	}
	switch locator.Kind {
	case core.TargetsTargetLocatorLocalBare,
		core.TargetsTargetLocatorSshBare,
		core.TargetsTargetLocatorSshHostBare:
		return false
	default:
		return true
	}
}

// fork: InstallConfiguredSessionGitCredentials installs the configured forge
// credentials before a worker starts, or removes them for a credential-free
// session. Does nothing for a bare target or when `[[git.credentials]]` is empty.
func InstallConfiguredSessionGitCredentials(git *core.GitConfig, noCredentials bool, executor core.CommandExecutor, locator *core.TargetsTargetLocator, workerRoot string) error {
	if len(git.Credentials) == 0 || !ReceivesSessionGitCredentials(locator) {
		return nil
	}
	var credentials []core.TokenCredential
	if !noCredentials {
		var err error
		credentials, err = git.ReadTokens()
		if err != nil {
			return err
		}
	}
	return InstallSessionGitCredentials(credentials, executor, locator, workerRoot)
}
