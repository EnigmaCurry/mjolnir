//go:build unix

package worker

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestStandingCheckR2OpenCodeGuardianProfilePerms(t *testing.T) {
	sourceRoot := t.TempDir()
	harness := core.HarnessKindOpenCode
	parentHome := filepath.Join(sourceRoot, harness.ID())
	orders := "Standing order: never run commands yourself."
	if err := core.AtomicWrite(filepath.Join(parentHome, harness.CredentialFileName()), []byte(`[{"provider":"secret"}]`)); err != nil {
		t.Fatal(err)
	}
	if err := core.AtomicWrite(filepath.Join(parentHome, "opencode.json"), []byte(`{"model":"test/model"}`)); err != nil {
		t.Fatal(err)
	}
	if err := core.AtomicWrite(filepath.Join(parentHome, harness.AgentInstructionsFile()), []byte(core.FormatStandingInstructionsSection(orders))); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"OPENCODE_CONFIG_CONTENT": `{"plugins":["/tmp/hooks/` + guardianPlugin + `","/tmp/hooks/` + opencodeMailboxPlugin + `"]}`,
	}
	harness.ConfigureStagedHomeEnvironment(parentHome, env)

	spec := &LaunchSpec{
		Harness:              harness,
		Command:              "opencode",
		Args:                 []string{"acp"},
		Environment:          env,
		StandingInstructions: &orders,
	}
	launch, err := reviewerLaunch(spec)
	if err != nil {
		t.Fatalf("reviewerLaunch: %v", err)
	}
	if launch.profile == "" {
		t.Fatal("expected non-empty private profile dir for OpenCode guardian reviewer")
	}

	profileInfo, err := os.Stat(launch.profile)
	if err != nil {
		t.Fatalf("stat profile dir: %v", err)
	}
	if perm := profileInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("guardian profile dir perms = %#o, want 0700", perm)
	}

	reviewerHome := harness.HomeFromEnvironment(launch.environment[harness.HomeEnv()])
	credPath := filepath.Join(reviewerHome, harness.CredentialFileName())
	credInfo, err := os.Stat(credPath)
	if err != nil {
		t.Fatalf("stat reviewer credentials: %v", err)
	}
	if perm := credInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("reviewer credentials perms = %#o, want 0600", perm)
	}

	if _, err := os.Stat(filepath.Join(reviewerHome, harness.AgentInstructionsFile())); err == nil {
		t.Fatal("guardian reviewer profile must not contain AGENTS.md")
	}

	reviewerRemoveProfile(launch.profile)
	if _, err := os.Stat(launch.profile); !os.IsNotExist(err) {
		t.Fatalf("guardian profile dir still exists after cleanup: %v", err)
	}
}
