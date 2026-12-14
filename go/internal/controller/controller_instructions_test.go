package controller

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/sessionruntime"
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

func countRecordedInPlaceRequests(t *testing.T, relayRoot string, method string) int {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(relayRoot, "in-place-move-requests.log"))
	if os.IsNotExist(err) {
		return 0
	}
	requireNoError(t, err)
	count := 0
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == method {
			count++
		}
	}
	return count
}

func waitForClearedHold(t *testing.T, ctx context.Context, control *sessionruntime.SessionManagerControl, admission *core.SessionAdmission) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		handle, err := control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
		if err == nil {
			lease, leaseErr := handle.LeaseConnection(ctx, admission)
			if leaseErr == nil {
				status, statusErr := lease.ConnectionMut().Client.Status(ctx)
				lease.Release()
				if statusErr == nil && status.InPlaceMoveHold == nil {
					return
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for worker InPlaceMoveHold to clear")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestStandingInstructionsTimeoutMidReloadReleasesHoldOnce(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	t.Setenv("MJ_TEST_RECORD_IN_PLACE_MOVE_REQUESTS", "1")
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	initial := "Orders before timeout."
	requireNoError(t, core.WriteSessionStandingInstructions(core.LatchRelaySession, initial))
	// Stand-in commits, marks Started, then stalls the reply for 3s before exiting.
	stallMarker := filepath.Join(relayRoot, "stall-in-place-restart-reply")
	requireNoError(t, os.WriteFile(stallMarker, []byte("1"), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	// Ensure the initial connection is established before starting the short timeout.
	_, err := channels.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)

	updated := "Orders after timeout."
	// Longer than candidate staging (~500ms), shorter than the 3s stalled reply.
	shortCtx, cancel := context.WithTimeout(ctx, 1800*time.Millisecond)
	_, err = fixture.Controller.SetSessionStandingInstructions(
		shortCtx, &admission, core.LatchRelaySession, &updated, true, stagedMoveExecutor(), &channels.Control,
	)
	cancel()
	if err == nil || !strings.Contains(err.Error(), "outcome is unknown") {
		t.Fatalf("expected unknown-outcome timeout error, got: %v", err)
	}
	if _, statErr := os.Stat(stallMarker); !os.IsNotExist(statErr) {
		t.Fatalf("timeout fired before RestartHarnessInPlace reached worker (stall marker still present: %v)", statErr)
	}
	// Sidecar stays updated.
	got, err := fixture.Controller.GetSessionStandingInstructions(core.LatchRelaySession)
	requireNoError(t, err)
	if got == nil || *got != updated {
		t.Fatalf("sidecar rolled back on timeout: got=%v want=%q", got, updated)
	}

	// The SAME session manager reconnects after the dropped lease and releases the hold ONCE.
	waitForClearedHold(t, ctx, &channels.Control, &admission)
	if releases := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); releases != 1 {
		t.Fatalf("release_in_place_move_dispatch count = %d, want 1 (never released twice)", releases)
	}

	// Subsequent clear --restart succeeds cleanly and releases its own hold once.
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, nil, true, stagedMoveExecutor(), &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted || res.Instructions != nil {
		t.Fatalf("unexpected follow-up clear --restart result: %+v", res)
	}
	if releases := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); releases != 2 {
		t.Fatalf("total release_in_place_move_dispatch count = %d, want 2", releases)
	}
}

func TestStandingInstructionsWorkerCrashMidReloadReleasesHoldOnce(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	t.Setenv("MJ_TEST_RECORD_IN_PLACE_MOVE_REQUESTS", "1")
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	// Simulate worker crash mid-reload: durable relay has an instructions-reload-* hold
	// persisted in Committed phase (as reconcileCommittedReload leaves it while the
	// restarted worker is still opening its harness).
	opID := core.InstructionsReloadOperationPrefix + "-worker-crash-1"
	worker.SeedCommittedHold(relayRoot, opID)

	// Phase 1: Daemon connects while worker is still Committed.
	// Actor must keep connection alive and NOT send a doomed release RPC yet.
	channels := StartSourceRelayManager(ctx, relayRoot)
	admission := store.SessionAdmission(core.LatchRelaySession)
	handle, err := channels.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)
	lease, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	status, err := lease.ConnectionMut().Client.Status(ctx)
	lease.Release()
	requireNoError(t, err)
	if status.InPlaceMoveHold == nil || status.InPlaceMoveHold.ReloadPhase == nil ||
		status.InPlaceMoveHold.ReloadPhase.Phase != core.InPlaceReloadPhaseCommitted {
		t.Fatalf("expected Committed hold while worker is mid-startup: %+v", status.InPlaceMoveHold)
	}
	if releases := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); releases != 0 {
		t.Fatalf("release_in_place_move_dispatch sent while still Committed: count = %d, want 0", releases)
	}
	// A concurrent set --restart while still Committed refuses cleanly with 409.
	orders := "Orders while prior reload committed."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &orders, true, stagedMoveExecutor(), &channels.Control,
	)
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition || !strings.Contains(err.Error(), "still in progress") {
		t.Fatalf("expected 409 still-in-progress refusal while Committed, got: %v", err)
	}
	requireNoError(t, channels.Shutdown.Shutdown(ctx))

	// Phase 2: Worker finishes opening its harness (finishCommittedReload -> Started).
	worker.FinishCommittedHold(relayRoot)

	reconnected := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, reconnected.Shutdown.Shutdown(ctx))
	}()
	waitForClearedHold(t, ctx, &reconnected.Control, &admission)
	if releases := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); releases != 1 {
		t.Fatalf("release_in_place_move_dispatch count after Committed->Started = %d, want 1", releases)
	}
}

func TestStandingInstructionsDaemonRestartMidReloadReleasesHoldOnce(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	t.Setenv("MJ_TEST_RECORD_IN_PLACE_MOVE_REQUESTS", "1")
	ctx := context.Background()

	for _, tc := range []struct {
		name string
		seed func(relayRoot, opID string)
	}{
		{
			name: "daemon-died-pre-commit",
			seed: func(relayRoot, opID string) { worker.SeedInPlaceHold(relayRoot, opID, false) },
		},
		{
			name: "daemon-died-after-started",
			seed: func(relayRoot, opID string) { worker.SeedInPlaceHold(relayRoot, opID, true) },
		},
		{
			name: "daemon-died-after-failed-commit",
			seed: func(relayRoot, opID string) { worker.SeedFailedAfterCommitHold(relayRoot, opID) },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
			defer fixture.Drop()
			relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

			opID := core.InstructionsReloadOperationPrefix + "-" + tc.name
			tc.seed(relayRoot, opID)

			// New daemon starts with no MoveOperation row and reconnects to the worker.
			channels := StartSourceRelayManager(ctx, relayRoot)
			defer func() {
				requireNoError(t, channels.Shutdown.Shutdown(ctx))
			}()
			admission := store.SessionAdmission(core.LatchRelaySession)
			waitForClearedHold(t, ctx, &channels.Control, &admission)

			// Wait briefly for a steady-state sync tick to prove no duplicate release is sent.
			time.Sleep(250 * time.Millisecond)
			if releases := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); releases != 1 {
				t.Fatalf("%s: release_in_place_move_dispatch count = %d, want 1", tc.name, releases)
			}
		})
	}
}

func TestStandingInstructionsHoldReleasedExactlyOnceAcrossPaths(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	t.Setenv("MJ_TEST_RECORD_IN_PLACE_MOVE_REQUESTS", "1")
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()
	admission := store.SessionAdmission(core.LatchRelaySession)

	// 1. Happy path set --restart -> exactly 1 release.
	v1 := "Standing orders v1."
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &v1, true, stagedMoveExecutor(), &channels.Control,
	)
	requireNoError(t, err)
	if !res.Restarted {
		t.Fatal("expected Restarted=true")
	}
	if got := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); got != 1 {
		t.Fatalf("after happy set: release count = %d, want 1", got)
	}

	// 2. Definite pre-commit rejection -> exactly 1 additional release (total 2).
	rejectMarker := filepath.Join(relayRoot, "reject-in-place-restart")
	requireNoError(t, os.WriteFile(rejectMarker, []byte("1"), 0o600))
	v2 := "Standing orders v2 rejected."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &v2, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected pre-commit rejection")
	}
	requireNoError(t, os.Remove(rejectMarker))
	if got := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); got != 2 {
		t.Fatalf("after pre-commit rejection: release count = %d, want 2", got)
	}

	// 3. Post-commit failure -> exactly 1 additional release (total 3).
	failMarker := filepath.Join(relayRoot, "fail-in-place-after-commit")
	requireNoError(t, os.WriteFile(failMarker, []byte("1"), 0o600))
	v3 := "Standing orders v3 failed after commit."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &v3, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected post-commit failure")
	}
	requireNoError(t, os.Remove(failMarker))
	if got := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); got != 3 {
		t.Fatalf("after post-commit failure: release count = %d, want 3", got)
	}

	// 4. Lost reply -> same session manager reconnects and releases hold once (total 4).
	loseMarker := filepath.Join(relayRoot, "lose-in-place-restart-reply")
	requireNoError(t, os.WriteFile(loseMarker, []byte("1"), 0o600))
	v4 := "Standing orders v4 lost reply."
	_, err = fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &v4, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil {
		t.Fatal("expected lost reply error")
	}
	waitForClearedHold(t, ctx, &channels.Control, &admission)
	time.Sleep(250 * time.Millisecond)
	if got := countRecordedInPlaceRequests(t, relayRoot, "release_in_place_move_dispatch"); got != 4 {
		t.Fatalf("after lost reply + reconnect: release count = %d, want 4", got)
	}
}

func TestMoveSessionRejectsReservedInstructionsReloadOperationID(t *testing.T) {
	ctrl := &Controller{}
	_, err := ctrl.MoveSessionManagedControlledWithAdmission(
		context.Background(),
		nil,
		nil,
		core.MoveSessionRequest{
			Preparation: core.MovePreparation{
				Selection:   core.MoveSelection{SessionID: "session-1"},
				OperationID: core.InstructionsReloadOperationPrefix + "-spoofed",
				Fingerprint: "fp-1",
			},
		},
		nil,
		core.ProcessExecutor{},
		nil,
		func() {},
	)
	if err == nil {
		t.Fatal("expected MoveSessionManagedControlledWithAdmission to reject reserved instructions-reload- prefix")
	}
	refusal, ok := core.RefusalOf(err)
	if !ok || refusal.Kind() != core.RefusalKindPrecondition || !strings.Contains(err.Error(), "reserved") {
		t.Fatalf("unexpected refusal for reserved move operation_id: %v", err)
	}
}
