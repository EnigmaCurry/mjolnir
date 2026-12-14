// Fork regression tests: ensure RuntimeState.SetSessionInstructions releases
// its RecoveryGate foreground admission on every path (set/clear, with/without
// --restart, success and error paths) so subsequent foreground operations
// (TryEnterForeground, another instructions update, container-upgrade, destroy)
// are never blocked on "Waiting for update standing instructions to stop".

package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/BrokkAi/mjolnir/go/internal/controller"
	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/store"
	"github.com/BrokkAi/mjolnir/go/internal/targets"
	"github.com/BrokkAi/mjolnir/go/internal/worker"
)

func assertSessionGateFree(t *testing.T, state *RuntimeState, sessionID, contextLabel string) {
	t.Helper()
	foreground, refusal := state.sessionGate().TryEnterForeground(sessionID, "verify gate free: "+contextLabel, core.LifecycleOriginPerson)
	if refusal != nil {
		t.Fatalf("%s: foreground gate still held on %s: holders=%v cause=%v", contextLabel, sessionID, refusal.Holders, refusal.Cause)
	}
	foreground.Release()
}

// waitSessionGateFree waits briefly for an asynchronous ManagedSessionLease
// return to be drained by the session actor, then verifies the foreground gate
// is completely released. If the foreground admission leaked, this fails.
func waitSessionGateFree(t *testing.T, state *RuntimeState, sessionID, contextLabel string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		foreground, refusal := state.sessionGate().TryEnterForeground(sessionID, "verify gate free: "+contextLabel, core.LifecycleOriginPerson)
		if refusal == nil {
			foreground.Release()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: foreground gate still held on %s after lease return drain: holders=%v cause=%v",
				contextLabel, sessionID, refusal.Holders, refusal.Cause)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func assertUpgradeLifecycleAdmitted(t *testing.T, ctx context.Context, state *RuntimeState, sessionID string) {
	t.Helper()
	entered := make(chan struct{})
	upgradeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	result, err := state.startOrJoinLifecycle(upgradeCtx, sessionID, lifecycleKindUpgradeContainer,
		func(_ context.Context, _ *RuntimeState, _ string, _ LifecycleControl, _ core.SessionAdmission) (daemonLifecycleResult, error) {
			close(entered)
			return daemonLifecycleResultDone{}, nil
		})
	if err != nil {
		t.Fatalf("start container-upgrade lifecycle on %s: %v", sessionID, err)
	}
	select {
	case <-entered:
	case <-upgradeCtx.Done():
		t.Fatalf("container-upgrade lifecycle on %s did not enter foreground (active=%+v)", sessionID, state.ActiveLifecycles())
	}
	if _, err := runtimeStateWaitLifecycleResult(upgradeCtx, result); err != nil {
		t.Fatalf("wait container-upgrade lifecycle on %s: %v", sessionID, err)
	}
	state.removeCompletedLifecycle(result)
}

func TestSetSessionInstructionsReleasesGateAcrossNonRestartAndErrorPaths(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !startupPromptTestStore(t) {
		return
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	cfg := runtimeTestConfig()
	bundle := cfg.Bundles["project"]
	bundle.Repositories[0].Destination = "main"
	cfg.Bundles["project"] = bundle
	if err := cfg.Save(); err != nil {
		t.Fatalf("save config: %v", err)
	}

	running := runtimeTestSession("inst-gate-running", core.DefaultWorkspaceID, core.SessionStateRunning)
	stopped := runtimeTestSession("inst-gate-stopped", core.DefaultWorkspaceID, core.SessionStateStopped)
	child := runtimeTestSession("inst-gate-child", core.DefaultWorkspaceID, core.SessionStateRunning)
	for _, s := range []*core.SessionRecord{&running, &stopped} {
		if err := store.SaveSession(s); err != nil {
			t.Fatalf("save session %s: %v", s.ID, err)
		}
	}
	resumeRegisterSubagent(t, &child, runtimeTestSubagent(child.ID, running.ID), false)

	state := testRuntimeStateLoadingTheStore(t)
	if err := state.ReloadController(ctx); err != nil {
		t.Fatalf("reload controller: %v", err)
	}

	orders1 := "Standing orders v1."
	orders2 := "Standing orders v2."
	empty := "   \n\t  "
	oversized := strings.Repeat("x", core.MaxStandingInstructionsBytes+1)
	badUTF8 := string([]byte{0xff, 0xfe, 0xfd})

	// 1. Set without --restart (success) must release the foreground gate.
	res, err := state.SetSessionInstructions(ctx, running.ID, &orders1, false)
	if err != nil {
		t.Fatalf("set without restart: %v", err)
	}
	if res.Restarted || res.Instructions == nil || *res.Instructions != orders1 {
		t.Fatalf("unexpected set result: %+v", res)
	}
	assertSessionGateFree(t, state, running.ID, "after set without restart")

	// A second SetSessionInstructions immediately after must succeed (not "Session is busy").
	res, err = state.SetSessionInstructions(ctx, running.ID, &orders2, false)
	if err != nil {
		t.Fatalf("second set without restart: %v", err)
	}
	if res.Instructions == nil || *res.Instructions != orders2 {
		t.Fatalf("unexpected second set result: %+v", res)
	}
	assertSessionGateFree(t, state, running.ID, "after second set without restart")

	// 2. Clear without --restart (success) must release the foreground gate.
	res, err = state.SetSessionInstructions(ctx, running.ID, nil, false)
	if err != nil {
		t.Fatalf("clear without restart: %v", err)
	}
	if res.Restarted || res.Instructions != nil {
		t.Fatalf("unexpected clear result: %+v", res)
	}
	assertSessionGateFree(t, state, running.ID, "after clear without restart")

	// 3. Error paths without --restart: unknown session, child session, invalid payloads.
	if _, err := state.SetSessionInstructions(ctx, "unknown-session-id", &orders1, false); err == nil {
		t.Fatal("expected error for unknown session")
	}
	assertSessionGateFree(t, state, "unknown-session-id", "after unknown session error")

	if _, err := state.SetSessionInstructions(ctx, child.ID, &orders1, false); err == nil {
		t.Fatal("expected error for child session")
	}
	assertSessionGateFree(t, state, child.ID, "after child session refusal")

	for label, bad := range map[string]string{
		"empty":     empty,
		"oversized": oversized,
		"bad-utf8":  badUTF8,
	} {
		val := bad
		if _, err := state.SetSessionInstructions(ctx, running.ID, &val, false); err == nil {
			t.Fatalf("expected validation error for %s", label)
		}
		assertSessionGateFree(t, state, running.ID, "after invalid payload "+label)
	}

	// 4. Error paths with --restart: stopped session, container-upgrade owns target, disconnected/no live worker.
	if _, err := state.SetSessionInstructions(ctx, stopped.ID, &orders1, true); err == nil {
		t.Fatal("expected error for stopped session with --restart")
	}
	assertSessionGateFree(t, state, stopped.ID, "after stopped session --restart error")
	if _, err := state.SetSessionInstructions(ctx, stopped.ID, nil, true); err == nil {
		t.Fatal("expected error for stopped session clear --restart")
	}
	assertSessionGateFree(t, state, stopped.ID, "after stopped session clear --restart error")

	// Container upgrade intent owns session.
	intent, err := store.BeginContainerUpgrade(running.ID, "upgrade-owns-test", new(atomic.Bool), targets.ContainerUpgradeTestPlan(running.ID), nil)
	if err != nil {
		t.Fatalf("begin container upgrade intent: %v", err)
	}
	if _, err := state.SetSessionInstructions(ctx, running.ID, &orders1, true); err == nil {
		t.Fatal("expected error when container upgrade owns session")
	}
	assertSessionGateFree(t, state, running.ID, "after container-upgrade-owned --restart error")
	if err := state.releaseRestartIntent(ctx, running.ID, intent.OperationID); err != nil {
		t.Fatalf("release restart intent: %v", err)
	}

	// Running session with no live worker connection (short context timeout / no actor).
	noWorkerCtx, noWorkerCancel := context.WithTimeout(ctx, 200*time.Millisecond)
	_, err = state.SetSessionInstructions(noWorkerCtx, running.ID, &orders1, true)
	noWorkerCancel()
	if err == nil {
		t.Fatal("expected error when no live worker connection exists")
	}
	assertSessionGateFree(t, state, running.ID, "after no-live-worker --restart error")

	// 5. Real foreground lifecycles (container-upgrade and destroy) must enter immediately.
	if _, err := state.SetSessionInstructions(ctx, running.ID, &orders1, false); err != nil {
		t.Fatalf("final set before lifecycle checks: %v", err)
	}
	assertUpgradeLifecycleAdmitted(t, ctx, state, running.ID)

	destroyCtx, destroyCancel := context.WithTimeout(ctx, 15*time.Second)
	defer destroyCancel()
	if err := state.ForceDestroySession(destroyCtx, stopped.ID, controller.BranchDispositionKeep); err != nil {
		t.Fatalf("ForceDestroySession after SetSessionInstructions failed: %v", err)
	}
}

func TestSetSessionInstructionsLiveRestartReleasesGateAndAllowsUpgradeAndDestroy(t *testing.T) {
	skipLocalBareOnWindows(t)
	const childEnv = "MJ_TEST_INSTRUCTIONS_GATE_LIVE_CHILD"
	if os.Getenv(childEnv) == "" {
		dir := t.TempDir()
		home := filepath.Join(dir, "home")
		if err := os.MkdirAll(home, 0o755); err != nil {
			t.Fatal(err)
		}
		runIsolatedChild(t, targets.NewIsolatedTest(targets.TestName(daemonTestsModule, t.Name())).
			Env(childEnv, "1").
			IsolatedStore(dir).
			Env(core.SessionIndexEnv, filepath.Join(dir, "sessionwiki")).
			Env("HOME", home).
			Env("XDG_DATA_HOME", filepath.Join(home, ".local/share")).
			Env("XDG_CONFIG_HOME", filepath.Join(home, ".config")).
			Env(core.LatchRelayMaxProtocol, strconv.FormatUint(uint64(core.RelayProtocolVersion), 10)))
		return
	}

	writer := store.InstallIsolatedTestWriter()
	t.Cleanup(func() {
		if err := writer.Shutdown(); err != nil {
			t.Errorf("shutdown isolated writer: %v", err)
		}
	})

	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()

	fixture := controller.TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	// Persist fixture config and session record so controller.ControllerLoad() sees them.
	if err := fixture.Controller.Config.Save(); err != nil {
		t.Fatalf("save fixture config: %v", err)
	}
	session := fixture.Controller.State.Sessions.GetShared(core.LatchRelaySession)
	if session == nil {
		t.Fatal("fixture missing LatchRelaySession")
	}
	if err := store.SaveSession(session); err != nil {
		t.Fatalf("save fixture session: %v", err)
	}

	channels := controller.StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		if err := channels.Shutdown.Shutdown(ctx); err != nil {
			t.Errorf("shutdown relay manager: %v", err)
		}
	}()

	recovery := channels.Control.SessionGate
	upgrades := WorkerUpgradeCoordinatorSpawn(channels.Control, recovery)
	state := runtimeStateNewWithControllerLoader(
		channels.Control,
		fixture.Controller,
		recovery,
		upgrades.Observer(),
		nil,
		controller.ControllerLoad,
	)
	if err := state.ReloadController(ctx); err != nil {
		t.Fatalf("reload controller: %v", err)
	}

	// 1. Live set --restart (success) must release the foreground gate.
	orders1 := "Live standing orders v1."
	res, err := state.SetSessionInstructions(ctx, core.LatchRelaySession, &orders1, true)
	if err != nil {
		t.Fatalf("live set --restart v1: %v", err)
	}
	if !res.Restarted || res.Instructions == nil || *res.Instructions != orders1 {
		t.Fatalf("unexpected live set v1 result: %+v", res)
	}
	waitSessionGateFree(t, state, core.LatchRelaySession, "after live set --restart v1")

	// 2. Second live set --restart immediately after must succeed (would fail with "Session is busy" if leaked).
	orders2 := "Live standing orders v2."
	res, err = state.SetSessionInstructions(ctx, core.LatchRelaySession, &orders2, true)
	if err != nil {
		t.Fatalf("live set --restart v2: %v", err)
	}
	if !res.Restarted || res.Instructions == nil || *res.Instructions != orders2 {
		t.Fatalf("unexpected live set v2 result: %+v", res)
	}
	waitSessionGateFree(t, state, core.LatchRelaySession, "after live set --restart v2")

	// 3. Live clear --restart (success) must release the foreground gate.
	res, err = state.SetSessionInstructions(ctx, core.LatchRelaySession, nil, true)
	if err != nil {
		t.Fatalf("live clear --restart: %v", err)
	}
	if !res.Restarted || res.Instructions != nil {
		t.Fatalf("unexpected live clear result: %+v", res)
	}
	waitSessionGateFree(t, state, core.LatchRelaySession, "after live clear --restart")

	// 4. Live --restart error path: pre-commit refusal must release the foreground gate.
	rejectPath := filepath.Join(relayRoot, "reject-in-place-restart")
	if err := os.WriteFile(rejectPath, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := state.SetSessionInstructions(ctx, core.LatchRelaySession, &orders1, true); err == nil {
		t.Fatal("expected pre-commit refusal error")
	}
	_ = os.Remove(rejectPath)
	waitSessionGateFree(t, state, core.LatchRelaySession, "after live pre-commit refusal")

	// 5. Live --restart error path: post-commit failure must release the foreground gate.
	failAfterPath := filepath.Join(relayRoot, "fail-in-place-after-commit")
	if err := os.WriteFile(failAfterPath, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := state.SetSessionInstructions(ctx, core.LatchRelaySession, &orders1, true); err == nil {
		t.Fatal("expected post-commit failure error")
	}
	_ = os.Remove(failAfterPath)
	waitSessionGateFree(t, state, core.LatchRelaySession, "after live post-commit failure")

	// 6. Live --restart error path: older worker build must refuse (409) and release the foreground gate.
	oldBuildPath := filepath.Join(relayRoot, "worker-build-override")
	if err := os.WriteFile(oldBuildPath, []byte("older-worker-build-8eaec17e7"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldChannels := controller.StartSourceRelayManager(ctx, relayRoot)
	oldUpgrades := WorkerUpgradeCoordinatorSpawn(oldChannels.Control, oldChannels.Control.SessionGate)
	oldState := runtimeStateNewWithControllerLoader(
		oldChannels.Control,
		fixture.Controller,
		oldChannels.Control.SessionGate,
		oldUpgrades.Observer(),
		nil,
		controller.ControllerLoad,
	)
	if err := oldState.ReloadController(ctx); err != nil {
		t.Fatalf("reload oldState controller: %v", err)
	}
	if _, err := oldState.SetSessionInstructions(ctx, core.LatchRelaySession, &orders1, true); err == nil {
		t.Fatal("expected old-worker refusal error")
	} else if refusal, ok := core.RefusalOf(err); !ok || refusal.Kind() != core.RefusalKindPrecondition {
		t.Fatalf("old-worker err = %v, want RefusalPrecondition", err)
	}
	waitSessionGateFree(t, oldState, core.LatchRelaySession, "after live old-worker refusal")
	if err := oldChannels.Shutdown.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown old-worker relay manager: %v", err)
	}
	_ = os.Remove(oldBuildPath)

	// 7. Re-run live set --restart (success), then verify container-upgrade lifecycle and ForceDestroySession
	//    both proceed immediately without blocking on "Waiting for update standing instructions to stop".
	res, err = state.SetSessionInstructions(ctx, core.LatchRelaySession, &orders1, true)
	if err != nil {
		t.Fatalf("live set --restart before lifecycles: %v", err)
	}
	if !res.Restarted {
		t.Fatal("expected Restarted=true")
	}
	assertUpgradeLifecycleAdmitted(t, ctx, state, core.LatchRelaySession)

	destroyCtx, destroyCancel := context.WithTimeout(ctx, 15*time.Second)
	defer destroyCancel()
	if err := state.ForceDestroySession(destroyCtx, core.LatchRelaySession, controller.BranchDispositionKeep); err != nil {
		t.Fatalf("ForceDestroySession after live set --restart failed: %v", err)
	}
}
