// fork: Tests for InstallSessionGitCredentials edge cases.

package workerstaging

import (
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestInstallSessionGitCredentialsRefusesAwsEc2RelativeWorkerRoot(t *testing.T) {
	ssh := core.SshTarget{Destination: "dev@ec2.example.test"}
	locator := &core.TargetsTargetLocator{
		Kind:       core.TargetsTargetLocatorAwsEc2,
		Profile:    "work",
		Region:     "us-east-1",
		InstanceID: "i-0123456789abcdef0",
		SSH:        &ssh,
		Workspace:  ".local/share/hel/workspaces/session-1",
	}
	workerRoot, err := core.WorkerRoot(locator, "session-1")
	if err != nil {
		t.Fatalf("WorkerRoot: %v", err)
	}
	creds := []core.TokenCredential{
		{URL: "https://forge.example/", Username: "git", Token: "secret-token"},
	}

	err = InstallSessionGitCredentials(creds, nil, locator, workerRoot)
	if err == nil {
		t.Fatal("expected AWS EC2 relative worker root with git credentials to be refused")
	}
	if !strings.Contains(err.Error(), "[[git.credentials]]") || !strings.Contains(err.Error(), "AWS EC2") || !strings.Contains(err.Error(), "--no-github-credentials") {
		t.Fatalf("unexpected refusal message: %v", err)
	}

	// Passing --no-github-credentials (empty credential slice) succeeds as a no-op.
	if err := InstallSessionGitCredentials(nil, nil, locator, workerRoot); err != nil {
		t.Fatalf("expected empty credentials on AWS EC2 to succeed, got: %v", err)
	}
}
