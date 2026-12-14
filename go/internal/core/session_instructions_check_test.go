package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestStandingCheckComposeByteIdenticalWhenStandingInstructionsUnsetOrEmpty(t *testing.T) {
	empty := ""
	cases := []struct {
		name  string
		facts InstructionContext
	}{
		{
			name: "top-level-parent-antigravity",
			facts: InstructionContext{
				Harness: HarnessKindAntigravity,
				Agents: &AgentTools{
					Role:                 SubagentMcpRoleParent,
					ReviewTools:          true,
					OrchestratorsEnabled: true,
				},
				HistoryTools: true,
			},
		},
		{
			name: "top-level-parent-codex",
			facts: InstructionContext{
				Harness: HarnessKindCodex,
				Agents: &AgentTools{
					Role: SubagentMcpRoleParent,
				},
			},
		},
		{
			name: "top-level-message-only-claude",
			facts: InstructionContext{
				Harness: HarnessKindClaude,
				Agents:  &AgentTools{Role: SubagentMcpRoleMessageOnly},
			},
		},
		{
			name: "top-level-opencode-plain",
			facts: InstructionContext{
				Harness: HarnessKindOpenCode,
			},
		},
		{
			name: "worker-child",
			facts: InstructionContext{
				Harness:         HarnessKindClaude,
				Agents:          &AgentTools{Role: SubagentMcpRoleChild},
				InstructionRole: ptrRole(InstructionRoleWorker),
			},
		},
		{
			name: "orchestrator-child",
			facts: InstructionContext{
				Harness: HarnessKindAntigravity,
				Agents:  &AgentTools{Role: SubagentMcpRoleOrchestrator},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			nilCtx := tc.facts
			nilCtx.StandingInstructions = nil
			emptyCtx := tc.facts
			emptyCtx.StandingInstructions = &empty

			gotNil := Compose(&nilCtx, "", false)
			gotEmpty := Compose(&emptyCtx, "", false)
			if gotNil != gotEmpty {
				t.Fatalf("empty string changed Compose output:\nnil:   %q\nempty: %q", gotNil, gotEmpty)
			}
			if strings.Contains(gotNil, StandingInstructionsHeading) {
				t.Fatalf("unset standing instructions still emitted heading:\n%s", gotNil)
			}
		})
	}
}

func TestStandingCheckSidecarPathTraversalPermsCorruptionAndConcurrency(t *testing.T) {
	layout := DataLayoutAt(t.TempDir())

	// Path traversal & invalid IDs must be rejected on read, write, and remove.
	for _, bad := range []string{"", ".", "..", "../escape", "a/b", `a\b`, "a\x00b", strings.Repeat("a", 65)} {
		if _, err := ReadSessionStandingInstructionsAt(layout, bad); err == nil {
			t.Errorf("ReadSessionStandingInstructionsAt(%q) succeeded, want error", bad)
		}
		if err := WriteSessionStandingInstructionsAt(layout, bad, "valid"); err == nil {
			t.Errorf("WriteSessionStandingInstructionsAt(%q) succeeded, want error", bad)
		}
		if err := RemoveSessionStandingInstructionsAt(layout, bad); err == nil {
			t.Errorf("RemoveSessionStandingInstructionsAt(%q) succeeded, want error", bad)
		}
	}

	sessionID := "fedcba9876543210fedcba9876543210"
	if err := WriteSessionStandingInstructionsAt(layout, sessionID, "Initial orders."); err != nil {
		t.Fatalf("write: %v", err)
	}
	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(filepath.Dir(layout.SessionStandingInstructions(sessionID)))
		if err != nil {
			t.Fatalf("stat session dir: %v", err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("session dir mode = %04o, want 0700", perm)
		}
	}

	// Corrupt/invalid/oversized/unreadable sidecar on disk must return an explicit error (never nil, nil).
	path := layout.SessionStandingInstructions(sessionID)
	for _, tc := range []struct {
		name string
		data []byte
	}{
		{"empty", []byte{}},
		{"whitespace-only", []byte("   \n\t ")},
		{"invalid-utf8", []byte{0xff, 0xfe, 'a'}},
		{"oversized", []byte(strings.Repeat("x", MaxStandingInstructionsBytes+1))},
	} {
		t.Run("corrupt-"+tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, tc.data, 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := ReadSessionStandingInstructionsAt(layout, sessionID)
			if err == nil {
				t.Fatalf("ReadSessionStandingInstructionsAt accepted corrupt %s sidecar: %v", tc.name, got)
			}
		})
	}

	// Concurrent reads, writes, and clears must never observe half-written content or panic.
	validA := strings.Repeat("A", 1024)
	validB := strings.Repeat("B", 1024)
	if err := WriteSessionStandingInstructionsAt(layout, sessionID, validA); err != nil {
		t.Fatalf("reset valid sidecar before concurrency test: %v", err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				switch (worker + j) % 3 {
				case 0:
					_ = WriteSessionStandingInstructionsAt(layout, sessionID, validA)
				case 1:
					_ = WriteSessionStandingInstructionsAt(layout, sessionID, validB)
				case 2:
					got, err := ReadSessionStandingInstructionsAt(layout, sessionID)
					if err != nil {
						t.Errorf("concurrent read failed: %v", err)
						return
					}
					if got != nil && *got != validA && *got != validB {
						t.Errorf("observed torn read of length %d", len(*got))
						return
					}
				}
			}
		}(i)
	}
	wg.Wait()
}

func TestStandingCheckWorkerLaunchConfigWireCompatibility(t *testing.T) {
	empty := ""
	base := WorkerLaunchConfig{
		SessionID:            "sess-wire-1",
		RunMode:              WorkerRunModeHarness,
		Subagents:            SubagentPolicy{Mode: SubagentPolicyNative},
		Harness:              HarnessKindClaude,
		BridgeCommand:        "claude-agent-acp",
		BridgeArgs:           []string{},
		Environment:          map[string]string{},
		Cwd:                  "/workspace",
		ExecutionPolicy:      ExecutionPolicyUnconstrained,
		ReviewTrigger:        ReviewTriggerOff,
		ClaudePermissionMode: ClaudePermissionModeAuto,
		MjolnirGuardian:      true,
		SubtleSubagents:      true,
		StandingInstructions: &empty,
	}
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatalf("marshal empty standing instructions: %v", err)
	}
	if strings.Contains(string(raw), "standing_instructions") {
		t.Fatalf("empty standing_instructions must be omitted on the wire: %s", raw)
	}

	// Prove WorkerLaunchConfig enforces DisallowUnknownFields (so older workers reject new JSON fields).
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		t.Fatal(err)
	}
	obj["future_unknown_field"] = "boom"
	withUnknown, err := json.Marshal(obj)
	if err != nil {
		t.Fatal(err)
	}
	var decoded WorkerLaunchConfig
	if err := json.Unmarshal(withUnknown, &decoded); err == nil || !strings.Contains(err.Error(), "unknown field") {
		t.Fatalf("expected unknown field rejection, got %v", err)
	}
}

// Reproduces Defect #1: InstructionContextFromLaunch does not check launch.IsManagedSubagent().
// If a managed child launch config carries MJOLNIR_MANAGED_SUBAGENT=1 alongside a reused
// parent Subagents policy (without SubagentKind/HandbackTool/Orchestrator), standing
// instructions leak into InstructionContext and Compose (used by staging delivery).
func TestStandingCheckInstructionContextFromLaunchBlocksManagedSubagentEnv(t *testing.T) {
	orders := "Top-level officer orders that must never reach a child."
	launch := WorkerLaunchConfig{
		Harness:              HarnessKindOpenCode,
		Subagents:            SubagentPolicy{Mode: SubagentPolicyMjolnir},
		Environment:          map[string]string{SessionManagedSubagentEnv: "1"},
		StandingInstructions: &orders,
	}
	if !launch.IsManagedSubagent() {
		t.Fatal("fixture must satisfy IsManagedSubagent")
	}
	facts := InstructionContextFromLaunch(&launch)
	if facts.StandingInstructions != nil {
		t.Fatalf("DEFECT: InstructionContextFromLaunch leaked StandingInstructions for IsManagedSubagent launch: %q", *facts.StandingInstructions)
	}
	if composed := Compose(&facts, "", false); strings.Contains(composed, orders) {
		t.Fatalf("DEFECT: Compose leaked StandingInstructions for IsManagedSubagent launch:\n%s", composed)
	}
}
