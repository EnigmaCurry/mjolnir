package server

import (
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

// TestStandingCheckR3MoveRequestRejectsReservedInstructionsReloadPrefix proves
// D4-R3b: Move confirmation accepts client-supplied preparation.operation_id
// (which is not part of MovePreparation.Fingerprint), so validateMoveRequest
// must reject the reserved "instructions-reload-" prefix; otherwise an ordinary
// in-place Move can claim an instructions-reload-* OperationID and have its hold
// prematurely classified/released as an orphaned standing-instructions reload.
func TestStandingCheckR3MoveRequestRejectsReservedInstructionsReloadPrefix(t *testing.T) {
	snapshot := sampleSnapshot()
	snapshot.Sessions.Rows.GetMut("session-1").Capabilities.MoveSession = true
	profile, target := "codex-1", "podman"
	preparation := core.MovePreparation{
		InPlace: true,
		Selection: core.MoveSelection{
			SessionID:        "session-1",
			ProfileID:        &profile,
			TargetTemplateID: &target,
		},
		SourceProfileID:        "codex-1",
		SourceTargetTemplateID: "podman",
		Fingerprint:            "fingerprint",
		OperationID:            core.InstructionsReloadOperationPrefix + "-client-supplied",
	}
	err := validateAction(ControllerActionMove{
		Request: &core.MoveSessionRequest{
			Preparation: preparation,
		},
	}, &snapshot)
	if err == nil {
		t.Fatalf("validateAction(move with OperationID=%q) succeeded, want rejection of reserved instructions-reload- prefix", preparation.OperationID)
	}
}
