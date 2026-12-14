package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestValidateStandingInstructions(t *testing.T) {
	if err := ValidateStandingInstructions("Rule 1: Always delegate edits."); err != nil {
		t.Fatalf("valid instructions rejected: %v", err)
	}
	exact := strings.Repeat("a", MaxStandingInstructionsBytes)
	if err := ValidateStandingInstructions(exact); err != nil {
		t.Fatalf("exact limit instructions rejected: %v", err)
	}
	tooBig := strings.Repeat("a", MaxStandingInstructionsBytes+1)
	if err := ValidateStandingInstructions(tooBig); err == nil || !strings.Contains(err.Error(), "limit") {
		t.Fatalf("oversized error = %v, want limit error", err)
	}
	for _, blank := range []string{"", "   \n\t  "} {
		if err := ValidateStandingInstructions(blank); err == nil {
			t.Fatalf("expected empty/whitespace %q to be rejected", blank)
		}
	}
	if err := ValidateStandingInstructions(string([]byte{0xff, 0xfe, 'x'})); err == nil || !strings.Contains(err.Error(), "UTF-8") {
		t.Fatalf("invalid UTF-8 error = %v, want UTF-8 error", err)
	}
}

func TestSessionStandingInstructionsStoreRoundTripAndMode(t *testing.T) {
	layout := DataLayoutAt(t.TempDir())
	sessionID := "0123456789abcdef0123456789abcdef"

	got, err := ReadSessionStandingInstructionsAt(layout, sessionID)
	if err != nil {
		t.Fatalf("read missing: %v", err)
	}
	if got != nil {
		t.Fatalf("missing instructions = %q, want nil", *got)
	}

	orders := "You change nothing by your own hand.\n"
	if err := WriteSessionStandingInstructionsAt(layout, sessionID, orders); err != nil {
		t.Fatalf("write: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(layout.SessionStandingInstructions(sessionID))
		if err != nil {
			t.Fatalf("stat sidecar: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("sidecar mode = %04o, want 0600", perm)
		}
	}

	got, err = ReadSessionStandingInstructionsAt(layout, sessionID)
	if err != nil {
		t.Fatalf("read after write: %v", err)
	}
	if got == nil || *got != orders {
		t.Fatalf("got = %v, want %q", got, orders)
	}

	updated := "Updated standing orders."
	if err := WriteSessionStandingInstructionsAt(layout, sessionID, updated); err != nil {
		t.Fatalf("overwrite: %v", err)
	}
	got, err = ReadSessionStandingInstructionsAt(layout, sessionID)
	if err != nil {
		t.Fatalf("read after overwrite: %v", err)
	}
	if got == nil || *got != updated {
		t.Fatalf("got = %v, want %q", got, updated)
	}

	if err := RemoveSessionStandingInstructionsAt(layout, sessionID); err != nil {
		t.Fatalf("remove: %v", err)
	}
	// Removing twice is idempotent.
	if err := RemoveSessionStandingInstructionsAt(layout, sessionID); err != nil {
		t.Fatalf("second remove: %v", err)
	}
	got, err = ReadSessionStandingInstructionsAt(layout, sessionID)
	if err != nil {
		t.Fatalf("read after remove: %v", err)
	}
	if got != nil {
		t.Fatalf("got after remove = %q, want nil", *got)
	}

	if err := WriteSessionStandingInstructionsAt(layout, "../escape", orders); err == nil {
		t.Fatal("expected invalid session id to be rejected")
	}
}

func TestComposeStandingInstructionsTopLevelOnlyAndOrdering(t *testing.T) {
	orders := "You change nothing by your own hand."

	// Top-level session with Mjolnir parent delegation tools: standing
	// instructions must appear AFTER the delegation routing policy under the
	// standing instructions heading.
	parent := InstructionContext{
		Harness: HarnessKindAntigravity,
		Agents: &AgentTools{
			Role:                 SubagentMcpRoleParent,
			ReviewTools:          true,
			OrchestratorsEnabled: true,
		},
		HistoryTools:         true,
		StandingInstructions: &orders,
	}
	composed := Compose(&parent, "", false)
	if !strings.Contains(composed, StandingInstructionsHeading) {
		t.Fatalf("top-level compose missing heading:\n%s", composed)
	}
	if !strings.Contains(composed, orders) {
		t.Fatalf("top-level compose missing orders:\n%s", composed)
	}
	delegationIdx := strings.Index(composed, DelegationRouting)
	ordersIdx := strings.Index(composed, StandingInstructionsHeading)
	if delegationIdx < 0 || ordersIdx <= delegationIdx {
		t.Fatalf("standing instructions must appear after delegation routing (delegation=%d, orders=%d)", delegationIdx, ordersIdx)
	}
	if !strings.HasSuffix(composed, FormatStandingInstructionsSection(orders)) {
		t.Fatalf("standing instructions must be the final section:\n%s", composed)
	}

	// Top-level session without mj-agents (message-only or no tools) still receives them.
	plainTopLevel := InstructionContext{
		Harness:              HarnessKindClaude,
		StandingInstructions: &orders,
	}
	if got := Compose(&plainTopLevel, "", false); !strings.Contains(got, orders) {
		t.Fatalf("plain top-level compose missing orders:\n%s", got)
	}

	// Child sessions must NEVER receive standing instructions, regardless of role.
	for _, tc := range []struct {
		name  string
		facts InstructionContext
	}{
		{
			name: "worker-child",
			facts: InstructionContext{
				Harness:              HarnessKindAntigravity,
				Agents:               &AgentTools{Role: SubagentMcpRoleChild},
				InstructionRole:      ptrRole(InstructionRoleWorker),
				StandingInstructions: &orders,
			},
		},
		{
			name: "oracle-child",
			facts: InstructionContext{
				Harness:              HarnessKindClaude,
				Agents:               &AgentTools{Role: SubagentMcpRoleChild},
				InstructionRole:      ptrRole(InstructionRoleOracle),
				StandingInstructions: &orders,
			},
		},
		{
			name: "reviewer-child",
			facts: InstructionContext{
				Harness:              HarnessKindCodex,
				Agents:               &AgentTools{Role: SubagentMcpRoleChild},
				InstructionRole:      ptrRole(InstructionRoleReviewer),
				StandingInstructions: &orders,
			},
		},
		{
			name: "brief-writer-child",
			facts: InstructionContext{
				Harness:              HarnessKindCodex,
				Agents:               &AgentTools{Role: SubagentMcpRoleChild},
				InstructionRole:      ptrRole(InstructionRoleBriefWriter),
				StandingInstructions: &orders,
			},
		},
		{
			name: "orchestrator-child",
			facts: InstructionContext{
				Harness:              HarnessKindAntigravity,
				Agents:               &AgentTools{Role: SubagentMcpRoleOrchestrator},
				StandingInstructions: &orders,
			},
		},
		{
			name: "fetch-only-child",
			facts: InstructionContext{
				Harness:              HarnessKindOpenCode,
				Agents:               &AgentTools{Role: SubagentMcpRoleFetchOnly},
				StandingInstructions: &orders,
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Compose(&tc.facts, "", false)
			if strings.Contains(got, orders) || strings.Contains(got, StandingInstructionsHeading) {
				t.Fatalf("%s leaked standing instructions:\n%s", tc.name, got)
			}
		})
	}
}

func TestInstructionContextFromLaunchStripsChildStandingInstructions(t *testing.T) {
	orders := "Top-level orders only."
	topLaunch := WorkerLaunchConfig{
		Harness:              HarnessKindOpenCode,
		StandingInstructions: &orders,
	}
	if ctx := InstructionContextFromLaunch(&topLaunch); ctx.StandingInstructions == nil || *ctx.StandingInstructions != orders {
		t.Fatalf("top-level launch lost standing instructions: %+v", ctx.StandingInstructions)
	}

	workerKind := SubagentKindWorker
	for _, tc := range []struct {
		name   string
		launch WorkerLaunchConfig
	}{
		{"subagent-kind", WorkerLaunchConfig{Harness: HarnessKindOpenCode, SubagentKind: &workerKind, StandingInstructions: &orders}},
		{"handback-tool", WorkerLaunchConfig{Harness: HarnessKindOpenCode, HandbackTool: true, StandingInstructions: &orders}},
		{"orchestrator", WorkerLaunchConfig{Harness: HarnessKindOpenCode, Orchestrator: true, StandingInstructions: &orders}},
		{"reviewer", WorkerLaunchConfig{Harness: HarnessKindOpenCode, ReviewerLaunch: &ReviewerLaunchConfig{Role: ReviewChildRoleReviewer}, StandingInstructions: &orders}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if ctx := InstructionContextFromLaunch(&tc.launch); ctx.StandingInstructions != nil {
				t.Fatalf("%s leaked standing instructions into InstructionContext", tc.name)
			}
		})
	}
}

func TestWorkerLaunchConfigStandingInstructionsJSON(t *testing.T) {
	base := WorkerLaunchConfig{
		SessionID:            "sess-1",
		RunMode:              WorkerRunModeHarness,
		Subagents:            SubagentPolicy{Mode: SubagentPolicyNative},
		Harness:              HarnessKindAntigravity,
		BridgeCommand:        "agy",
		BridgeArgs:           []string{"acp"},
		Environment:          map[string]string{},
		Cwd:                  "/workspace",
		ExecutionPolicy:      ExecutionPolicyUnconstrained,
		ReviewTrigger:        ReviewTriggerOff,
		ClaudePermissionMode: ClaudePermissionModeAuto,
		MjolnirGuardian:      true,
		SubtleSubagents:      true,
	}
	// Omitted when unset so older workers see no new field.
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatalf("marshal without instructions: %v", err)
	}
	if strings.Contains(string(raw), "standing_instructions") {
		t.Fatalf("standing_instructions should be omitted when nil: %s", raw)
	}

	orders := "Never edit directly."
	base.StandingInstructions = &orders
	raw, err = json.Marshal(base)
	if err != nil {
		t.Fatalf("marshal with instructions: %v", err)
	}
	var decoded WorkerLaunchConfig
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal with instructions: %v", err)
	}
	if decoded.StandingInstructions == nil || *decoded.StandingInstructions != orders {
		t.Fatalf("decoded StandingInstructions = %v, want %q", decoded.StandingInstructions, orders)
	}
}

func TestReadSessionStandingInstructionsCorruptAndBounded(t *testing.T) {
	layout := DataLayoutAt(t.TempDir())
	sessionID := "0123456789abcdef0123456789abcdef"
	path := layout.SessionStandingInstructions(sessionID)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}

	// Oversized file is rejected before loading and error names path + `mj instructions clear`.
	if err := os.WriteFile(path, []byte(strings.Repeat("a", MaxStandingInstructionsBytes+4096)), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := ReadSessionStandingInstructionsAt(layout, sessionID)
	if err == nil {
		t.Fatal("expected error for oversized sidecar")
	}
	for _, want := range []string{path, "mj instructions clear --session " + sessionID, "limit"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("oversized error %q missing %q", err.Error(), want)
		}
	}

	// Invalid UTF-8 file names path + `mj instructions clear`.
	if err := os.WriteFile(path, []byte{0xff, 0xfe}, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = ReadSessionStandingInstructionsAt(layout, sessionID)
	if err == nil {
		t.Fatal("expected error for invalid UTF-8 sidecar")
	}
	for _, want := range []string{path, "mj instructions clear --session " + sessionID, "UTF-8"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("utf8 error %q missing %q", err.Error(), want)
		}
	}

	// Non-regular entry (directory) at sidecar path is rejected as corrupt.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	_, err = ReadSessionStandingInstructionsAt(layout, sessionID)
	if err == nil {
		t.Fatal("expected error for directory at sidecar path")
	}
	if !strings.Contains(err.Error(), "not a regular file") || !strings.Contains(err.Error(), "mj instructions clear --session "+sessionID) {
		t.Fatalf("directory error = %q", err.Error())
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	// Symlink at sidecar path is rejected before opening.
	target := filepath.Join(t.TempDir(), "target.md")
	if err := os.WriteFile(target, []byte("Valid text."), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err == nil {
		_, err = ReadSessionStandingInstructionsAt(layout, sessionID)
		if err == nil {
			t.Fatal("expected error for symlink at sidecar path")
		}
		if !strings.Contains(err.Error(), "not a regular file") {
			t.Fatalf("symlink error = %q", err.Error())
		}
	}
}

func TestClassifyOrphanedInPlaceMoveHoldTable(t *testing.T) {
	boolPtr := func(v bool) *bool { return &v }
	phasePtr := func(p InPlaceReloadPhaseKind, msg string) *InPlaceReloadPhase {
		return &InPlaceReloadPhase{Phase: p, Message: msg}
	}

	activeMove := &MoveOperation{
		OperationID:  "move-1",
		InPlace:      true,
		Phase:        MovePhaseCapturing,
		InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced},
	}
	fencedFailedMove := &MoveOperation{
		OperationID:  "move-1",
		InPlace:      true,
		Phase:        MovePhaseFailed,
		InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateHoldingDispatch, ExpectedStoreID: "store-1"},
	}
	completedMove := &MoveOperation{
		OperationID:  "move-1",
		InPlace:      true,
		Phase:        MovePhaseCompleted,
		InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced},
	}
	failedUnfencedMove := &MoveOperation{
		OperationID:  "move-1",
		InPlace:      true,
		Phase:        MovePhaseFailed,
		InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced},
	}
	otherMove := &MoveOperation{
		OperationID:  "move-other",
		InPlace:      true,
		Phase:        MovePhaseCompleted,
		InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced},
	}
	crossTargetMove := &MoveOperation{
		OperationID:  "move-1",
		InPlace:      false,
		Phase:        MovePhaseCompleted,
		InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced},
	}

	cases := []struct {
		name             string
		hold             InPlaceMoveHold
		currentMove      *MoveOperation
		wantKind         OrphanedInPlaceMoveHoldActionKind
		wantExpected     *bool
		checkOperationID bool
	}{
		// Standing-instructions reload holds: ALWAYS Release with ExpectedHarnessRestarted=nil.
		{
			name:             "instructions-reload pre-commit nil move",
			hold:             InPlaceMoveHold{OperationID: "instructions-reload-1", HarnessRestarted: false, ReloadPhase: nil},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},
		{
			name:             "instructions-reload committed nil move",
			hold:             InPlaceMoveHold{OperationID: "instructions-reload-2", HarnessRestarted: false, ReloadPhase: phasePtr(InPlaceReloadPhaseCommitted, "")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},
		{
			name:             "instructions-reload started nil move",
			hold:             InPlaceMoveHold{OperationID: "instructions-reload-3", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},
		{
			name:             "instructions-reload failed-after-commit nil move",
			hold:             InPlaceMoveHold{OperationID: "instructions-reload-4", HarnessRestarted: false, ReloadPhase: phasePtr(InPlaceReloadPhaseFailedAfterCommit, "boom")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},
		{
			name:             "instructions-reload unaffected by unrelated active MoveOperation",
			hold:             InPlaceMoveHold{OperationID: "instructions-reload-5", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      activeMove,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},

		// Ordinary in-place Move holds: must match 8eaec17e7 classification verbatim.
		{
			name:             "ordinary move pre-commit nil owner -> Release(false)",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: false, ReloadPhase: nil},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     boolPtr(false),
			checkOperationID: true,
		},
		{
			name:             "ordinary move restarted without phase nil owner -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: true, ReloadPhase: nil},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:             "ordinary move committed nil owner -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: false, ReloadPhase: phasePtr(InPlaceReloadPhaseCommitted, "")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:             "ordinary move started nil owner -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:             "ordinary move failed-after-commit nil owner -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: false, ReloadPhase: phasePtr(InPlaceReloadPhaseFailedAfterCommit, "boom")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:        "ordinary move active owner -> OwnedByActiveMove",
			hold:        InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: false, ReloadPhase: nil},
			currentMove: activeMove,
			wantKind:    OrphanedInPlaceMoveHoldOwnedByActiveMove,
		},
		{
			name:        "ordinary move fenced owner awaiting reload -> OwnedByActiveMove",
			hold:        InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: false, ReloadPhase: phasePtr(InPlaceReloadPhaseCommitted, "")},
			currentMove: fencedFailedMove,
			wantKind:    OrphanedInPlaceMoveHoldOwnedByActiveMove,
		},
		{
			name:             "ordinary move completed owner -> Release(nil)",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      completedMove,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},
		{
			name:             "ordinary move failed unfenced owner + FailedAfterCommit -> Release(nil)",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: false, ReloadPhase: phasePtr(InPlaceReloadPhaseFailedAfterCommit, "boom")},
			currentMove:      failedUnfencedMove,
			wantKind:         OrphanedInPlaceMoveHoldRelease,
			wantExpected:     nil,
			checkOperationID: true,
		},
		{
			name:             "ordinary move failed unfenced owner + Started -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      failedUnfencedMove,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:             "ordinary move mismatched owner -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      otherMove,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:             "ordinary move non-inplace owner -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-1", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      crossTargetMove,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		// Prefix boundaries: only exact "instructions-reload-" matches.
		{
			name:             "prefix without dash is ordinary move -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "instructions-reload", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
		{
			name:             "substring in move id is ordinary move -> KeepUnsettled",
			hold:             InPlaceMoveHold{OperationID: "move-instructions-reload-1", HarnessRestarted: true, ReloadPhase: phasePtr(InPlaceReloadPhaseStarted, "")},
			currentMove:      nil,
			wantKind:         OrphanedInPlaceMoveHoldKeepUnsettled,
			checkOperationID: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyOrphanedInPlaceMoveHold(&tc.hold, tc.currentMove)
			if got.Kind != tc.wantKind {
				t.Fatalf("Kind = %v, want %v", got.Kind, tc.wantKind)
			}
			if tc.checkOperationID && got.OperationID != tc.hold.OperationID {
				t.Fatalf("OperationID = %q, want %q", got.OperationID, tc.hold.OperationID)
			}
			if tc.wantExpected == nil {
				if got.ExpectedHarnessRestarted != nil {
					t.Fatalf("ExpectedHarnessRestarted = %v, want nil", *got.ExpectedHarnessRestarted)
				}
			} else {
				if got.ExpectedHarnessRestarted == nil || *got.ExpectedHarnessRestarted != *tc.wantExpected {
					t.Fatalf("ExpectedHarnessRestarted = %v, want %v", got.ExpectedHarnessRestarted, *tc.wantExpected)
				}
			}
		})
	}
}

func ptrRole(r InstructionRole) *InstructionRole { return &r }
