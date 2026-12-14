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

// TestStandingCheckR2AmbiguousReloadDoesNotWedgeWorkerHold verifies D2-R2:
// when RestartHarnessInPlace loses its reply after the worker has already
// committed and started the replacement harness, the session must not stay
// permanently wedged behind an orphaned `instructions-reload-*` dispatch hold
// that blocks queued prompts and all future reloads/moves even after reconnect.
func TestStandingCheckR2AmbiguousReloadDoesNotWedgeWorkerHold(t *testing.T) {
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
	loseReplyMarker := filepath.Join(relayRoot, "lose-in-place-restart-reply")
	requireNoError(t, os.WriteFile(loseReplyMarker, []byte("1"), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	admission := store.SessionAdmission(core.LatchRelaySession)
	updated := "Updated orders after dropped reply."
	_, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &updated, true, stagedMoveExecutor(), &channels.Control,
	)
	if err == nil || !strings.Contains(err.Error(), "outcome is unknown") {
		_ = channels.Shutdown.Shutdown(ctx)
		t.Fatalf("expected ambiguous reload error, got %v", err)
	}
	requireNoError(t, channels.Shutdown.Shutdown(ctx))

	// Remove fault injection if not already consumed by the stand-in relay, and
	// reconnect a fresh session manager (simulating daemon reconnect/restart,
	// where orphaned holds are reconciled).
	if rmErr := os.Remove(loseReplyMarker); rmErr != nil && !os.IsNotExist(rmErr) {
		t.Fatalf("remove marker: %v", rmErr)
	}
	reconnected := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, reconnected.Shutdown.Shutdown(ctx))
	}()

	handle, err := reconnected.Control.WaitForSession(ctx, core.LatchRelaySession, upgradeLeaseTimeout)
	requireNoError(t, err)
	lease, err := handle.LeaseConnection(ctx, &admission)
	requireNoError(t, err)
	status, err := lease.ConnectionMut().Client.Status(ctx)
	lease.Release()
	requireNoError(t, err)

	if status.InPlaceMoveHold != nil {
		t.Fatalf("worker dispatch hold remained permanently stuck after ambiguous instructions reload + reconnect: %+v", status.InPlaceMoveHold)
	}

	next := "Follow-up standing orders after recovery."
	res, err := fixture.Controller.SetSessionStandingInstructions(
		ctx, &admission, core.LatchRelaySession, &next, true, stagedMoveExecutor(), &reconnected.Control,
	)
	if err != nil {
		t.Fatalf("subsequent set --restart blocked after ambiguous reload: %v", err)
	}
	if !res.Restarted || res.Instructions == nil || *res.Instructions != next {
		t.Fatalf("unexpected follow-up reload result: %+v", res)
	}
}

// TestStandingCheckR2OldWorkerWithoutStandingInstructionsAllowsInPlaceMove verifies
// D5 is a no-op for sessions without standing instructions: an ordinary in-place
// Move on an older worker build must still succeed without refusing or forcing a
// worker restart.
func TestStandingCheckR2OldWorkerWithoutStandingInstructionsAllowsInPlaceMove(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !stagedIsolated(t) {
		return
	}
	installIsolatedWriter(t)
	ctx := context.Background()
	fixture := TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)
	requireNoError(t, os.WriteFile(filepath.Join(relayRoot, "worker-build-override"), []byte("older-worker-build-8eaec17e7"), 0o600))

	channels := StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		requireNoError(t, channels.Shutdown.Shutdown(ctx))
	}()

	admission := store.SessionAdmission(core.LatchRelaySession)
	operation := InPlaceOperation(&fixture.Controller, InPlaceDestinationProfile)
	if err := fixture.Controller.ExecuteMove(ctx, &admission, &operation, nil, stagedMoveExecutor(), &channels.Control, MoveSourceRelay{}); err != nil {
		t.Fatalf("ordinary in-place Move without standing instructions failed on older worker: %v", err)
	}
}
