// Port of the `#[cfg(test)]` module of mj-session-runtime/src/worker_client/reviewer.rs.

package sessionruntime

import (
	"errors"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestOldWorkerCompletionWithoutDeliveryStatusCountsAsDelivered(t *testing.T) {
	delivered, err := subagentCompletionDelivery(core.RelayResponsePayloadSubagentRequestCompleted{})
	if err != nil {
		t.Fatal(err)
	}
	if !delivered {
		t.Fatal("an old worker's completion must count as delivered")
	}
	delivered, err = subagentCompletionDelivery(core.RelayResponsePayloadSubagentRequestCompletedWithDelivery{
		DeliveredToWaiter: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	if delivered {
		t.Fatal("a completion the waiter did not receive must not count as delivered")
	}
}

// fork: Port of no_longer_pending_elicitation_rejection_carries_refusal_and_keeps_relay_rejected.
func TestNoLongerPendingElicitationRejectionCarriesRefusalAndKeepsRelayRejected(t *testing.T) {
	for _, message := range []string{
		`elicitation "q1" is no longer pending`,
		`elicitation "q1" was cancelled before it was answered`,
	} {
		raw := &RelayRejected{Err: core.RelayProtocolError{
			Code:      core.RelayErrorCodeInvalidState,
			Message:   message,
			Retryable: false,
		}}
		classified := classifyElicitationRejection(raw)
		if !core.IsElicitationAlreadyResolved(classified) {
			t.Fatalf("expected already-resolved refusal for %q, got %v", message, classified)
		}
		var rejected *RelayRejected
		if !errors.As(classified, &rejected) || rejected.IsRetryable() {
			t.Fatalf("RelayRejected must stay on the unwrap chain so the session actor keeps its connection: %v", classified)
		}
		if !IsFinalRejection(classified) {
			t.Fatalf("IsFinalRejection must remain true for %q", message)
		}
	}

	validation := &RelayRejected{Err: core.RelayProtocolError{
		Code:      core.RelayErrorCodeInvalidState,
		Message:   "required field 'choice' is missing",
		Retryable: false,
	}}
	if core.IsElicitationAlreadyResolved(classifyElicitationRejection(validation)) {
		t.Fatal("validation rejection must not be classified as already-resolved")
	}
}
