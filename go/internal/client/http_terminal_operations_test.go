// fork: Port of already_resolved_http_error_attaches_refusal from fork's mj-client/src/http/terminal_operations.rs.

package client

import (
	"net/http"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestAlreadyResolvedHTTPErrorAttachesRefusal(t *testing.T) {
	code := core.ElicitationAlreadyResolvedCode
	conflict := classifyElicitationHTTPError(&HttpApiError{
		Status:  http.StatusConflict,
		Code:    &code,
		Message: "that question was already resolved",
	})
	if !core.IsElicitationAlreadyResolved(conflict) {
		t.Fatalf("409 %s must attach already-resolved refusal, got %v", code, conflict)
	}

	gone := classifyElicitationHTTPError(&HttpApiError{
		Status:  http.StatusGone,
		Message: "gone",
	})
	if !core.IsElicitationAlreadyResolved(gone) {
		t.Fatalf("410 Gone must attach already-resolved refusal, got %v", gone)
	}

	otherConflict := classifyElicitationHTTPError(&HttpApiError{
		Status:  http.StatusConflict,
		Message: "another operation is already running",
	})
	if core.IsElicitationAlreadyResolved(otherConflict) {
		t.Fatal("unrelated 409 must not attach already-resolved refusal")
	}

	internal := classifyElicitationHTTPError(&HttpApiError{
		Status:  http.StatusInternalServerError,
		Message: "internal failure",
	})
	if core.IsElicitationAlreadyResolved(internal) {
		t.Fatal("500 must not attach already-resolved refusal")
	}
}
