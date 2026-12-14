package controller

import (
	"context"
	"os"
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
