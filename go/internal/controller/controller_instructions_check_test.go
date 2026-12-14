package controller

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/sessionruntime"
	"github.com/BrokkAi/mjolnir/go/internal/store"
	"github.com/BrokkAi/mjolnir/go/internal/worker"
)

func TestStandingCheckChildRolesForceDestroyAndStoppedRestart(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !inRegistrationChild(t, "MJ_TEST_STANDING_INSTRUCTIONS_CHECK_CRUD_CHILD") {
		return
	}
	installIsolatedWriter(t)
	project := t.TempDir()
	config := registrationConfig()
	config.Targets["localhost"] = core.TargetTemplateLocalBare{}
	ctrl := registrationController(config)

	policy := mjolnirPolicy()
	policy.Orchestrators = true
	orders := "Top-level officer orders only."
	reg, err := ctrl.RegisterSessionReportingReview("codex", "", "localhost", "officer", SessionLaunchOptions{
		WorkspaceID:          core.DefaultWorkspaceID,
		ProjectDirectory:     &project,
		Subagents:            policy,
		StandingInstructions: &orders,
	})
	requireNoError(t, err)
	parentID := reg.ID
	ctrl.State.Sessions.IndexMut(parentID).Target = core.TargetLocatorLocalBare{WorkerRoot: workerRootOf(parentID)}
	saveFixtureState(t, ctrl)

	// Spawn oracle, orchestrator, reviewer, and brief-writer children; verify none
	// receive the parent's standing instructions, even if a stale sidecar exists
	// on disk for the child's own session ID.
	orchReq := workerRequest(parentID, "orch", "orch-1", "orchestrate")
	orchReq.Orchestrator = true
	oracleReq := workerRequest(parentID, "oracle", "oracle-1", "advise")
	oracleReq.Kind = core.SubagentKindOracle
	reviewerReq := workerRequest(parentID, "reviewer", "rev-1", "review")
	reviewerReq.Kind = core.SubagentKindReviewer
	reviewerReq.ReviewerLaunch = &core.ReviewerLaunchConfig{
		Role:            core.ReviewChildRoleReviewer,
		Harness:         core.HarnessKindCodex,
		ExecutionPolicy: core.ExecutionPolicyUnconstrained,
	}
	briefReq := workerRequest(parentID, "brief", "brief-1", "brief")
	briefReq.Kind = core.SubagentKindReviewer
	briefReq.ReviewerLaunch = &core.ReviewerLaunchConfig{
		Role:            core.ReviewChildRoleBriefWriter,
		Harness:         core.HarnessKindCodex,
		ExecutionPolicy: core.ExecutionPolicyUnconstrained,
	}

	var childIDs []string
	for _, tc := range []struct {
		name string
		req  func() (core.SubagentRecord, error)
	}{
		{"orchestrator", func() (core.SubagentRecord, error) { return ctrl.RegisterSubagent(orchReq) }},
		{"oracle", func() (core.SubagentRecord, error) { return ctrl.RegisterSubagent(oracleReq) }},
		{"reviewer", func() (core.SubagentRecord, error) { return ctrl.RegisterSubagent(reviewerReq) }},
		{"brief-writer", func() (core.SubagentRecord, error) { return ctrl.RegisterSubagent(briefReq) }},
	} {
		child, err := tc.req()
		requireNoError(t, err)
		childID := child.ChildSessionID
		childIDs = append(childIDs, childID)

		// Plant a stale sidecar under childID (simulating a session that had
		// standing instructions before becoming a child).
		requireNoError(t, core.WriteSessionStandingInstructions(childID, "stale child sidecar"))

		backend := localBareLocator(childID)
		launch, err := ctrl.currentWorkerLaunchConfig(childID, &backend)
		requireNoError(t, err)
		if launch.StandingInstructions != nil {
			t.Fatalf("%s child leaked StandingInstructions = %q", tc.name, *launch.StandingInstructions)
		}
		// Clean up planted sidecar.
		requireNoError(t, core.RemoveSessionStandingInstructions(childID))
	}

	// PUT with restart=true on a stopped session must refuse with RefusalPrecondition (409)
	// and leave the sidecar unchanged.
	ctx := context.Background()
	ctrl.State.Sessions.IndexMut(parentID).State = core.SessionStateStopped
	ctrl.State.Sessions.IndexMut(parentID).Target = nil
	saveFixtureState(t, ctrl)

	parentAdmission := store.SessionAdmission(parentID)
	replacement := "Must not apply on stopped restart."
	_, err = ctrl.SetSessionStandingInstructions(ctx, &parentAdmission, parentID, &replacement, true, core.ProcessExecutor{}, nil)
	if err == nil {
		t.Fatal("expected refusal for restart=true on stopped session")
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("stopped restart error = %v, want RefusalPrecondition (409)", err)
	}
	got, err := ctrl.GetSessionStandingInstructions(parentID)
	requireNoError(t, err)
	if got == nil || *got != orders {
		t.Fatalf("sidecar mutated after refused stopped restart: got=%v want=%q", got, orders)
	}

	// ForceDestroySession cleans up the sidecar as well.
	for _, cid := range childIDs {
		ctrl.State.Sessions.IndexMut(cid).State = core.SessionStateStopped
		ctrl.State.Sessions.IndexMut(cid).Target = nil
	}
	saveFixtureState(t, ctrl)
	for _, cid := range childIDs {
		cAdm := store.SessionAdmission(cid)
		permit, err := store.WorkerPermitAcquire(ctx, cid, &cAdm)
		requireNoError(t, err)
		_, err = ctrl.ForceDestroySession(permit.Scope(ctx), cid, core.ProcessExecutor{}, BranchDispositionKeep)
		requireNoError(t, err)
		permit.Release()
	}
	sidecar := core.CurrentDataLayout().SessionStandingInstructions(parentID)
	permit, err := store.WorkerPermitAcquire(ctx, parentID, &parentAdmission)
	requireNoError(t, err)
	defer permit.Release()
	_, err = ctrl.ForceDestroySession(permit.Scope(ctx), parentID, core.ProcessExecutor{}, BranchDispositionKeep)
	requireNoError(t, err)
	if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
		t.Fatalf("sidecar still exists after ForceDestroySession: err=%v", err)
	}
}

func TestStandingCheckRestartInPlacePreservesLiveNativeSessionIDAndWritesLaunchJSON(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	// Record a live native session ID in the relay that differs from SQLite's stale one.
	stale := "stale-db-native-id"
	fixture.Controller.State.Sessions.IndexMut(core.LatchRelaySession).NativeSessionID = &stale
	seed, err := worker.DurableRelayOpen(relayRoot, core.LatchRelaySession, "1.0.0")
	requireNoError(t, err)
	_, err = seed.RecordObservation(core.RelayObservationSessionOpened{
		NativeSessionID: "live-relay-native-id",
		Resumed:         true,
	})
	requireNoError(t, err)
	seed.Shutdown()

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	orders := "Live reload orders."
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &orders, true, stagedMoveExecutor(), &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted {
		t.Fatalf("expected Restarted=true")
	}

	// Verify the worker's committed launch.json received both the live native session ID
	// and the new standing instructions.
	launchPath := filepath.Join(fixture.WorkerRoot, "launch.json")
	reloaded, err := core.WorkerLaunchConfigRead(launchPath)
	requireNoError(t, err)
	if reloaded.NativeSessionID == nil || *reloaded.NativeSessionID != "live-relay-native-id" {
		t.Fatalf("reloaded launch.json NativeSessionID = %v, want live-relay-native-id", reloaded.NativeSessionID)
	}
	if reloaded.StandingInstructions == nil || *reloaded.StandingInstructions != orders {
		t.Fatalf("reloaded launch.json StandingInstructions = %v, want %q", reloaded.StandingInstructions, orders)
	}

	// Clear with --restart removes standing_instructions from launch.json while keeping live NativeSessionID.
	res, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, nil, true, stagedMoveExecutor(), &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted {
		t.Fatalf("expected Restarted=true on clear")
	}
	reloaded, err = core.WorkerLaunchConfigRead(launchPath)
	requireNoError(t, err)
	if reloaded.StandingInstructions != nil {
		t.Fatalf("reloaded launch.json still has StandingInstructions = %q after clear", *reloaded.StandingInstructions)
	}
	if reloaded.NativeSessionID == nil || *reloaded.NativeSessionID != "live-relay-native-id" {
		t.Fatalf("reloaded launch.json NativeSessionID after clear = %v, want live-relay-native-id", reloaded.NativeSessionID)
	}
}

// Reproduces Defect #5b: when an existing sidecar on disk is corrupt (e.g., empty/invalid UTF-8/oversized),
// SetSessionStandingInstructions(..., restart: true) fails at controller_instructions.go:199 even when
// trying to clear or replace it with valid instructions.
func TestStandingCheckCorruptSidecarBlockedOnRestartRecovery(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	// Corrupt the existing sidecar on disk with invalid UTF-8.
	sidecar := core.CurrentDataLayout().SessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, os.MkdirAll(filepath.Dir(sidecar), 0o700))
	requireNoError(t, os.WriteFile(sidecar, []byte{0xff, 0xfe, 0x00}, 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	valid := "Recovered valid standing orders."
	_, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &valid, true, stagedMoveExecutor(), &channels.Control,
	)
	if err != nil {
		t.Fatalf("DEFECT: replacing corrupt sidecar with restart=true failed: %v", err)
	}
}

// Reproduces Defect #6a: when a session is in SessionStateDisconnected and no live worker
// connects, SetSessionStandingInstructions(..., restart: true) returns an untyped error
// (HTTP 500) instead of core.RefusalPrecondition (HTTP 409).
func TestStandingCheckDisconnectedSessionRestartReturnsPreconditionRefusal(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !inRegistrationChild(t, "MJ_TEST_STANDING_INSTRUCTIONS_DISCONNECTED_CHILD") {
		return
	}
	installIsolatedWriter(t)
	project := t.TempDir()
	config := registrationConfig()
	config.Targets["localhost"] = core.TargetTemplateLocalBare{}
	ctrl := registrationController(config)

	reg, err := ctrl.RegisterSessionReportingReview("codex", "", "localhost", "officer", SessionLaunchOptions{
		WorkspaceID:      core.DefaultWorkspaceID,
		ProjectDirectory: &project,
		Subagents:        mjolnirPolicy(),
	})
	requireNoError(t, err)
	ctrl.State.Sessions.IndexMut(reg.ID).State = core.SessionStateDisconnected
	ctrl.State.Sessions.IndexMut(reg.ID).Target = core.TargetLocatorLocalBare{WorkerRoot: workerRootOf(reg.ID)}
	saveFixtureState(t, ctrl)

	ctx, cancel := context.WithCancel(context.Background())
	channels, err := sessionruntime.SpawnSessionManager(ctx)
	requireNoError(t, err)
	defer func() {
		cancel()
		_ = channels.Shutdown.Shutdown(context.Background())
	}()

	admission := store.SessionAdmission(reg.ID)
	orders := "Orders on disconnected session."
	_, err = ctrl.SetSessionStandingInstructions(
		context.Background(), &admission, reg.ID, &orders, true, core.ProcessExecutor{}, &channels.Control,
	)
	if err == nil {
		t.Fatal("expected error for disconnected session with no live worker")
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("DEFECT: disconnected restart error = %v (type %T), want core.RefusalPrecondition (HTTP 409) instead of HTTP 500", err, err)
	}
}

// Verifies busy-turn refusal live via stagedIsolated(t) (unlike the author's
// TestStandingInstructionsRestartRefusedWhileTurnRunning which silently ran 0 tests).
func TestStandingCheckBusyTurnRefusedWithoutCancellation(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	seed, err := worker.DurableRelayOpen(relayRoot, core.LatchRelaySession, "1.0.0")
	requireNoError(t, err)
	seed.Handle(core.RelayRequestEnvelope{
		RequestID:       "seed-busy",
		ProtocolVersion: core.RelayProtocolVersion,
		Request: core.RelayRequestSubmit{
			CommandID: "cmd-running",
			Command:   core.RelayCommandPrompt{Prompt: textPrompt("still working")},
		},
	})
	claimed, err := seed.ClaimPendingCommands(true)
	requireNoError(t, err)
	if len(claimed) != 1 {
		t.Fatalf("claimed %d commands, want 1", len(claimed))
	}
	seed.Shutdown()

	initial := "Existing standing orders."
	requireNoError(t, core.WriteSessionStandingInstructions(core.LatchRelaySession, initial))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	handle, err := channels.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)
	leaseBefore, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	beforeStatus, err := leaseBefore.ConnectionMut().Client.Status(ctx)
	requireNoError(t, err)
	leaseBefore.Release()
	if beforeStatus.ActivePrompt == nil {
		t.Fatalf("expected active prompt before busy restart test")
	}
	activeBeforeID := beforeStatus.ActivePrompt.CommandID

	replacement := "Must not replace while busy."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &replacement, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil || !strings.Contains(err.Error(), "in progress") {
		t.Fatalf("busy restart error = %v, want busy turn refusal", err)
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("busy restart error = %v, want RefusalPrecondition (409)", err)
	}
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != initial {
		t.Fatalf("instructions changed on refused busy restart: got=%v, want %q", got, initial)
	}
	lease, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	defer lease.Release()
	status, err := lease.ConnectionMut().Client.Status(ctx)
	requireNoError(t, err)
	if status.ActivePrompt == nil || status.ActivePrompt.CommandID != activeBeforeID {
		t.Fatalf("active prompt was unexpectedly altered: got=%+v want=%q", status.ActivePrompt, activeBeforeID)
	}
	if status.InPlaceMoveHold != nil {
		t.Fatalf("dispatch hold leaked after busy refusal: %+v", status.InPlaceMoveHold)
	}
}

// Reproduces Defect #6a (existing relay hold): when another in-place hold is already
// active on the worker, HoldInPlaceMoveDispatch returns RelayErrorCodeInvalidState,
// which controller_instructions.go:167 wraps as a plain error (HTTP 500) instead of
// core.RefusalPrecondition (HTTP 409).
func TestStandingCheckExistingHoldReturnsPreconditionRefusal(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	handle, err := channels.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)
	lease, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	storeID := *lease.ConnectionMut().Operational.Get().StoreID
	_, err = lease.ConnectionMut().Client.HoldInPlaceMoveDispatch(ctx, "other-in-place-op", storeID)
	requireNoError(t, err)
	lease.Release()

	orders := "Orders while another hold is active."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &orders, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected error when worker already has an active dispatch hold")
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("DEFECT: existing hold error = %v (type %T), want core.RefusalPrecondition (HTTP 409) instead of HTTP 500", err, err)
	}
}
