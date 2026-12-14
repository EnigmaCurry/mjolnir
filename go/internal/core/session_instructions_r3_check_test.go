package core

import "testing"

// classifyOrphanedHold8eaec17e7 is the exact pre-change implementation of
// ClassifyOrphanedInPlaceMoveHold at base commit 8eaec17e7.
func classifyOrphanedHold8eaec17e7(hold *InPlaceMoveHold, currentMove *MoveOperation) OrphanedInPlaceMoveHoldAction {
	var owner *MoveOperation
	if currentMove != nil && currentMove.InPlace && currentMove.OperationID == hold.OperationID {
		owner = currentMove
	}
	if owner != nil && (owner.IsActive() || owner.AwaitsWorkerReload()) {
		return OrphanedInPlaceMoveHoldAction{Kind: OrphanedInPlaceMoveHoldOwnedByActiveMove}
	}
	settled := owner != nil && (owner.Phase == MovePhaseCompleted ||
		(!owner.IsActive() &&
			!owner.InPlaceState.IsFenced() &&
			hold.ReloadPhase != nil && hold.ReloadPhase.Phase == InPlaceReloadPhaseFailedAfterCommit))
	if settled || (!hold.HarnessRestarted && hold.ReloadPhase == nil) {
		action := OrphanedInPlaceMoveHoldAction{Kind: OrphanedInPlaceMoveHoldRelease, OperationID: hold.OperationID}
		if !settled {
			notRestarted := false
			action.ExpectedHarnessRestarted = &notRestarted
		}
		return action
	}
	return OrphanedInPlaceMoveHoldAction{Kind: OrphanedInPlaceMoveHoldKeepUnsettled, OperationID: hold.OperationID}
}

func TestStandingCheckR3OrdinaryMoveClassificationMatches8eaec17e7(t *testing.T) {
	phasePtr := func(p InPlaceReloadPhaseKind) *InPlaceReloadPhase {
		return &InPlaceReloadPhase{Phase: p}
	}
	holdIDs := []string{
		"move-1",
		"move-instructions-reload-1",
		"instructions-reload",
		"other-op",
	}
	reloadPhases := []*InPlaceReloadPhase{
		nil,
		phasePtr(InPlaceReloadPhaseCommitted),
		phasePtr(InPlaceReloadPhaseStarted),
		phasePtr(InPlaceReloadPhaseFailedAfterCommit),
	}
	moves := []*MoveOperation{
		nil,
		{OperationID: "move-1", InPlace: true, Phase: MovePhaseCapturing, InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced}},
		{OperationID: "move-1", InPlace: true, Phase: MovePhaseFailed, InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateHoldingDispatch, ExpectedStoreID: "s1"}},
		{OperationID: "move-1", InPlace: true, Phase: MovePhaseCompleted, InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced}},
		{OperationID: "move-1", InPlace: true, Phase: MovePhaseFailed, InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced}},
		{OperationID: "move-1", InPlace: false, Phase: MovePhaseCompleted, InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced}},
		{OperationID: "move-other", InPlace: true, Phase: MovePhaseCompleted, InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced}},
	}

	for _, id := range holdIDs {
		for _, restarted := range []bool{false, true} {
			for _, phase := range reloadPhases {
				for _, move := range moves {
					hold := InPlaceMoveHold{
						OperationID:      id,
						HarnessRestarted: restarted,
						ReloadPhase:      phase,
					}
					want := classifyOrphanedHold8eaec17e7(&hold, move)
					got := ClassifyOrphanedInPlaceMoveHold(&hold, move)
					if got.Kind != want.Kind || got.OperationID != want.OperationID ||
						(got.ExpectedHarnessRestarted == nil) != (want.ExpectedHarnessRestarted == nil) ||
						(got.ExpectedHarnessRestarted != nil && *got.ExpectedHarnessRestarted != *want.ExpectedHarnessRestarted) {
						t.Fatalf("mismatch vs 8eaec17e7 for hold=%+v move=%+v: got=%+v want=%+v", hold, move, got, want)
					}
				}
			}
		}
	}
}

// TestStandingCheckR3ActiveMoveWithInstructionsReloadPrefixIsNotReleased proves
// D4-R3a: when a live/fenced in-place MoveOperation in SQLite owns a hold whose
// OperationID starts with "instructions-reload-", ClassifyOrphanedInPlaceMoveHold
// must return OwnedByActiveMove (like 8eaec17e7), NOT Release(nil).
func TestStandingCheckR3ActiveMoveWithInstructionsReloadPrefixIsNotReleased(t *testing.T) {
	const opID = InstructionsReloadOperationPrefix + "-spoofed-move"
	cases := []struct {
		name string
		move *MoveOperation
	}{
		{
			name: "active-in-place-move",
			move: &MoveOperation{
				OperationID:  opID,
				InPlace:      true,
				Phase:        MovePhaseCapturing,
				InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateUnfenced},
			},
		},
		{
			name: "fenced-failed-in-place-move-awaiting-reload",
			move: &MoveOperation{
				OperationID:  opID,
				InPlace:      true,
				Phase:        MovePhaseFailed,
				InPlaceState: InPlaceMoveState{Kind: InPlaceMoveStateHoldingDispatch, ExpectedStoreID: "store-1"},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hold := InPlaceMoveHold{
				OperationID:      opID,
				HarnessRestarted: true,
				ReloadPhase:      &InPlaceReloadPhase{Phase: InPlaceReloadPhaseStarted},
			}
			got := ClassifyOrphanedInPlaceMoveHold(&hold, tc.move)
			if got.Kind != OrphanedInPlaceMoveHoldOwnedByActiveMove {
				t.Fatalf("ClassifyOrphanedInPlaceMoveHold(%q, %s) = %+v, want OrphanedInPlaceMoveHoldOwnedByActiveMove",
					opID, tc.name, got)
			}
		})
	}
}
