package controller

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/store"
	"github.com/BrokkAi/mjolnir/go/internal/worker"
)

func TestStandingInstructionsLaunchIsolationAndCrud(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !inRegistrationChild(t, "MJ_TEST_STANDING_INSTRUCTIONS_CRUD_CHILD") {
		return
	}
	installIsolatedWriter(t)
	project := t.TempDir()
	config := registrationConfig()
	config.Targets["localhost"] = core.TargetTemplateLocalBare{}
	ctrl := registrationController(config)

	orders := "You change nothing by your own hand."
	reg, err := ctrl.RegisterSessionReportingReview("codex", "", "localhost", "officer", SessionLaunchOptions{
		WorkspaceID:          core.DefaultWorkspaceID,
		ProjectDirectory:     &project,
		Subagents:            mjolnirPolicy(),
		StandingInstructions: &orders,
	})
	requireNoError(t, err)
	parentID := reg.ID

	// Sidecar was written and is returned by GetSessionStandingInstructions.
	got, err := ctrl.GetSessionStandingInstructions(parentID)
	requireNoError(t, err)
	if got == nil || *got != orders {
		t.Fatalf("got = %v, want %q", got, orders)
	}

	// Top-level WorkerLaunchConfig carries StandingInstructions.
	parentBackend := localBareLocator(parentID)
	parentLaunch, err := ctrl.currentWorkerLaunchConfig(parentID, &parentBackend)
	requireNoError(t, err)
	if parentLaunch.StandingInstructions == nil || *parentLaunch.StandingInstructions != orders {
		t.Fatalf("parent launch StandingInstructions = %v, want %q", parentLaunch.StandingInstructions, orders)
	}

	// Spawned sub-agent child NEVER inherits standing instructions.
	ctrl.State.Sessions.IndexMut(parentID).Target = core.TargetLocatorLocalBare{WorkerRoot: workerRootOf(parentID)}
	saveFixtureState(t, ctrl)
	child, err := ctrl.RegisterSubagent(workerRequest(parentID, "worker task", "worker-1", "do work"))
	requireNoError(t, err)
	childID := child.ChildSessionID
	childBackend := localBareLocator(childID)
	childLaunch, err := ctrl.currentWorkerLaunchConfig(childID, &childBackend)
	requireNoError(t, err)
	if childLaunch.StandingInstructions != nil {
		t.Fatalf("child launch leaked StandingInstructions = %q", *childLaunch.StandingInstructions)
	}

	// Refuses setting or clearing standing instructions on a child session.
	ctx := context.Background()
	admission := store.SessionAdmission(childID)
	_, err = ctrl.SetSessionStandingInstructions(ctx, &admission, childID, &orders, false, core.ProcessExecutor{}, nil)
	if err == nil || !strings.Contains(err.Error(), "sub-agent") {
		t.Fatalf("child set error = %v, want sub-agent refusal", err)
	}
	_, err = ctrl.SetSessionStandingInstructions(ctx, &admission, childID, nil, false, core.ProcessExecutor{}, nil)
	if err == nil || !strings.Contains(err.Error(), "sub-agent") {
		t.Fatalf("child clear error = %v, want sub-agent refusal", err)
	}

	// Refuses oversized instructions (> 64 KiB).
	parentAdmission := store.SessionAdmission(parentID)
	tooBig := strings.Repeat("x", core.MaxStandingInstructionsBytes+1)
	_, err = ctrl.SetSessionStandingInstructions(ctx, &parentAdmission, parentID, &tooBig, false, core.ProcessExecutor{}, nil)
	if err == nil || !strings.Contains(err.Error(), "limit") {
		t.Fatalf("oversized error = %v, want size limit refusal", err)
	}

	// Update without restart updates sidecar and subsequent launch config.
	updated := "Updated standing orders."
	res, err := ctrl.SetSessionStandingInstructions(ctx, &parentAdmission, parentID, &updated, false, core.ProcessExecutor{}, nil)
	requireNoError(t, err)
	if res.Restarted || res.Instructions == nil || *res.Instructions != updated {
		t.Fatalf("unexpected set result: %+v", res)
	}
	parentLaunch, err = ctrl.currentWorkerLaunchConfig(parentID, &parentBackend)
	requireNoError(t, err)
	if parentLaunch.StandingInstructions == nil || *parentLaunch.StandingInstructions != updated {
		t.Fatalf("launch after update = %v, want %q", parentLaunch.StandingInstructions, updated)
	}

	// Clear without restart removes sidecar and omits StandingInstructions.
	res, err = ctrl.SetSessionStandingInstructions(ctx, &parentAdmission, parentID, nil, false, core.ProcessExecutor{}, nil)
	requireNoError(t, err)
	if res.Restarted || res.Instructions != nil {
		t.Fatalf("unexpected clear result: %+v", res)
	}
	got, err = ctrl.GetSessionStandingInstructions(parentID)
	requireNoError(t, err)
	if got != nil {
		t.Fatalf("instructions after clear = %q, want nil", *got)
	}
	parentLaunch, err = ctrl.currentWorkerLaunchConfig(parentID, &parentBackend)
	requireNoError(t, err)
	if parentLaunch.StandingInstructions != nil {
		t.Fatalf("launch after clear = %q, want nil", *parentLaunch.StandingInstructions)
	}

	// Destroying the session removes any remaining sidecar file.
	_, err = ctrl.SetSessionStandingInstructions(ctx, &parentAdmission, parentID, &orders, false, core.ProcessExecutor{}, nil)
	requireNoError(t, err)
	sidecar := core.CurrentDataLayout().SessionStandingInstructions(parentID)
	if _, err := os.Stat(sidecar); err != nil {
		t.Fatalf("sidecar missing before destroy: %v", err)
	}
	// Destroy child first so foreign key allows destroying parent.
	ctrl.State.Sessions.IndexMut(childID).State = core.SessionStateStopped
	ctrl.State.Sessions.IndexMut(childID).Target = nil
	ctrl.State.Sessions.IndexMut(parentID).State = core.SessionStateStopped
	ctrl.State.Sessions.IndexMut(parentID).Target = nil
	saveFixtureState(t, ctrl)
	childPermit, err := store.WorkerPermitAcquire(ctx, childID, &admission)
	requireNoError(t, err)
	requireNoError(t, ctrl.DestroySessionControlled(childPermit.Scope(ctx), childID, core.ProcessExecutor{}))
	childPermit.Release()

	destroyPermit, err := store.WorkerPermitAcquire(ctx, parentID, &parentAdmission)
	requireNoError(t, err)
	defer destroyPermit.Release()
	requireNoError(t, ctrl.DestroySessionControlled(destroyPermit.Scope(ctx), parentID, core.ProcessExecutor{}))
	if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
		t.Fatalf("sidecar still exists after destroy: err=%v", err)
	}
}

func TestStandingInstructionsRestartInPlace(t *testing.T) {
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
	orders := "Reloaded in-place orders."
	executor := stagedMoveExecutor()

	// Idle session: --restart reloads harness in place and updates sidecar.
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &orders, true, executor, &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted || res.Instructions == nil || *res.Instructions != orders {
		t.Fatalf("unexpected reload result: %+v", res)
	}
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != orders {
		t.Fatalf("stored instructions = %v, want %q", got, orders)
	}

	// Clear with --restart also reloads harness in place and removes sidecar.
	res, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, nil, true, executor, &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted || res.Instructions != nil {
		t.Fatalf("unexpected clear reload result: %+v", res)
	}
	got, err = fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got != nil {
		t.Fatalf("stored instructions after clear = %q, want nil", *got)
	}
}

func TestStandingInstructionsRestartRefusedWhileTurnRunning(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	// Seed an active in-flight turn in the relay before starting the manager.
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
		t.Fatal("expected an active prompt before busy restart test")
	}
	activeBeforeID := beforeStatus.ActivePrompt.CommandID

	replacement := "Must not replace while busy."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &replacement, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil || !strings.Contains(err.Error(), "in progress") {
		t.Fatalf("busy restart error = %v, want busy turn refusal", err)
	}
	// Stored instructions stayed unchanged and active prompt was not cancelled.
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

func TestStandingInstructionsAmbiguousReloadKeepsSidecarAndReportsUnknown(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	initial := "Original orders."
	requireNoError(t, core.WriteSessionStandingInstructions(core.LatchRelaySession, initial))
	requireNoError(t, os.WriteFile(filepath.Join(relayRoot, "lose-in-place-restart-reply"), []byte("1"), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	updated := "Updated orders after dropped reply."
	_, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &updated, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected error when restart reply is dropped")
	}
	if !strings.Contains(err.Error(), "outcome is unknown") || !strings.Contains(err.Error(), "next harness start") {
		t.Fatalf("unexpected ambiguous reload error: %v", err)
	}

	// Sidecar MUST stay updated (source of truth), NEVER rolled back to initial.
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != updated {
		t.Fatalf("sidecar rolled back on ambiguous reload: got=%v want=%q", got, updated)
	}
	// Worker had already committed the new launch.json before dropping its reply.
	reloaded, err := core.WorkerLaunchConfigRead(filepath.Join(fixture.WorkerRoot, "launch.json"))
	requireNoError(t, err)
	if reloaded.StandingInstructions == nil || *reloaded.StandingInstructions != updated {
		t.Fatalf("committed launch.json standing instructions = %v, want %q", reloaded.StandingInstructions, updated)
	}
}

func TestStandingInstructionsReloadFailedAfterCommitKeepsSidecarAndReleasesHold(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	initial := "Original orders."
	requireNoError(t, core.WriteSessionStandingInstructions(core.LatchRelaySession, initial))
	requireNoError(t, os.WriteFile(filepath.Join(relayRoot, "fail-in-place-after-commit"), []byte("1"), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	updated := "Updated orders before post-commit failure."
	_, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &updated, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected error on post-commit harness failure")
	}
	if !strings.Contains(err.Error(), "next harness start") {
		t.Fatalf("unexpected post-commit failure error: %v", err)
	}
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != updated {
		t.Fatalf("sidecar rolled back after post-commit failure: got=%v want=%q", got, updated)
	}
	// Hold must be released cleanly so the worker is not stuck held.
	handle, err := channels.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)
	lease, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	defer lease.Release()
	status, err := lease.ConnectionMut().Client.Status(ctx)
	requireNoError(t, err)
	if status.InPlaceMoveHold != nil {
		t.Fatalf("dispatch hold leaked after post-commit failure: %+v", status.InPlaceMoveHold)
	}
}

func TestStandingInstructionsPreCommitRejectionRollsBackSidecarAndReturns409(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	initial := "Original orders before pre-commit refusal."
	requireNoError(t, core.WriteSessionStandingInstructions(core.LatchRelaySession, initial))
	requireNoError(t, os.WriteFile(filepath.Join(relayRoot, "reject-in-place-restart"), []byte("1"), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	updated := "Should roll back on definite pre-commit refusal."
	_, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &updated, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected pre-commit refusal error")
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("pre-commit refusal error = %v (type %T), want RefusalPrecondition (409)", err, err)
	}
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != initial {
		t.Fatalf("sidecar was not rolled back on pre-commit refusal: got=%v want=%q", got, initial)
	}
	stagedAssertCandidatesEmpty(t, fixture.WorkerRoot)
	handle, err := channels.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)
	lease, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	defer lease.Release()
	status, err := lease.ConnectionMut().Client.Status(ctx)
	requireNoError(t, err)
	if status.InPlaceMoveHold != nil {
		t.Fatalf("dispatch hold leaked after pre-commit refusal: %+v", status.InPlaceMoveHold)
	}
}

func TestStandingInstructionsOldWorkerRefusesRestartAllowsStoreAndBlocksInPlaceMove(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()

	// Direct gate unit checks.
	current := core.WorkerBuildID()
	old := "older-worker-build-8eaec17e7"
	if err := EnsureWorkerSupportsStandingInstructions("s1", &current); err != nil {
		t.Fatalf("current build rejected: %v", err)
	}
	for _, build := range []*string{nil, &old} {
		err := EnsureWorkerSupportsStandingInstructions("s1", build)
		refusal, ok := core.RefusalOf(err)
		if !ok || refusal.Kind() != core.RefusalKindPrecondition || !strings.Contains(err.Error(), "mj restart --session s1") {
			t.Fatalf("old build (%v) err = %v, want 409 naming mj restart", build, err)
		}
	}

	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)
	requireNoError(t, os.WriteFile(filepath.Join(relayRoot, "worker-build-override"), []byte(old), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	orders := "Orders stored while worker is old."

	// 1. set --restart against an older worker refuses with 409 naming mj restart, without modifying sidecar.
	_, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &orders, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected set --restart refusal on older worker")
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("old worker set --restart err = %v, want RefusalPrecondition (409)", err)
	}
	if !strings.Contains(err.Error(), "predates standing instructions") || !strings.Contains(err.Error(), "mj restart --session "+core.LatchRelaySession) {
		t.Fatalf("old worker set --restart message = %q", err.Error())
	}
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got != nil {
		t.Fatalf("sidecar modified on refused old-worker set --restart: %q", *got)
	}

	// 2. clear --restart against an older worker also refuses cleanly with 409 naming mj restart.
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, nil, true, stagedMoveExecutor(), &channels.Control,
	)
	refusal, ok = core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition || !strings.Contains(err.Error(), "mj restart --session "+core.LatchRelaySession) {
		t.Fatalf("old worker clear --restart err = %v, want 409 naming mj restart", err)
	}

	// 3. set WITHOUT --restart stores the instructions cleanly.
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &orders, false, stagedMoveExecutor(), &channels.Control,
	)
	requireNoError(t, err)
	if res.Restarted || res.Instructions == nil || *res.Instructions != orders {
		t.Fatalf("unexpected set without restart result: %+v", res)
	}

	// 4. In-place Move against the older worker refuses cleanly BEFORE fencing/holding dispatch
	//    and never delivers standing_instructions to the older worker.
	operation := InPlaceOperation(&fixture.Controller, InPlaceDestinationProfile)
	moveErr := fixture.Controller.ExecuteMove(ctx, &admission, &operation, nil, stagedMoveExecutor(), &channels.Control, MoveSourceRelay{})
	if moveErr == nil {
		t.Fatal("expected in-place Move refusal on older worker with standing instructions")
	}
	if !strings.Contains(moveErr.Error(), "predates standing instructions") || !strings.Contains(moveErr.Error(), "mj restart --session "+core.LatchRelaySession) {
		t.Fatalf("old worker in-place Move error = %q", moveErr.Error())
	}
	if operation.InPlaceState.IsFenced() {
		t.Fatal("in-place Move fenced an older worker before refusing standing instructions")
	}
	// Stored instructions were NOT dropped.
	got, err = fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != orders {
		t.Fatalf("standing instructions dropped after refused in-place Move: got=%v want=%q", got, orders)
	}
}

func TestStandingInstructionsCorruptSidecarFailsLaunchClearlyAndClearRecovers(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	sidecar := core.CurrentDataLayout().SessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, os.MkdirAll(filepath.Dir(sidecar), 0o700))
	requireNoError(t, os.WriteFile(sidecar, []byte{0xff, 0xfe, 0x00}, 0o600))

	// Launch fails clearly, naming both the sidecar path and `mj instructions clear`.
	backend := localBareLocator(core.LatchRelaySession)
	_, err := fixture.Controller.currentWorkerLaunchConfig(core.LatchRelaySession, &backend)
	if err == nil {
		t.Fatal("expected launch failure with corrupt sidecar")
	}
	for _, want := range []string{sidecar, "mj instructions clear --session " + core.LatchRelaySession} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("corrupt launch error %q missing %q", err.Error(), want)
		}
	}

	// clear --restart recovers cleanly from a corrupt sidecar.
	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()
	admission := store.SessionAdmission(core.LatchRelaySession)
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, nil, true, stagedMoveExecutor(), &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted || res.Instructions != nil {
		t.Fatalf("unexpected clear --restart recovery result: %+v", res)
	}
	if _, statErr := os.Stat(sidecar); !os.IsNotExist(statErr) {
		t.Fatalf("corrupt sidecar still exists after clear --restart: %v", statErr)
	}
}
