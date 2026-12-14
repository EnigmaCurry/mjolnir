package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestStandingCheckSessionInstructionsAPIAuthAndEdgeCases(t *testing.T) {
	backend := newInstructionsFakeBackend()
	app, _ := instructionsTestApp(t, backend, func(snapshot *ViewerSnapshot) {})

	do := func(method, path string, body string, contentType string, authed bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if authed {
			req.Header.Set("Authorization", "Bearer test-api-token")
		}
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, req)
		return rec
	}

	// Auth required on all four routes.
	for _, tc := range []struct {
		method, path, body, ct string
	}{
		{http.MethodPost, "/api/v1/sessions", `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel"}`, "application/json"},
		{http.MethodGet, "/api/v1/sessions/session-1/instructions", "", ""},
		{http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"orders"}`, "application/json"},
		{http.MethodDelete, "/api/v1/sessions/session-1/instructions", "", ""},
	} {
		rec := do(tc.method, tc.path, tc.body, tc.ct, false)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthed %s %s status = %d, want 401", tc.method, tc.path, rec.Code)
		}
	}

	// Missing Content-Type on PUT -> 415.
	if rec := do(http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"ok"}`, "", true); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("missing content-type PUT status = %d, want 415", rec.Code)
	}

	// Unknown JSON field on PUT -> 422 (deny_unknown_fields).
	if rec := do(http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"ok","extra":true}`, "application/json", true); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("unknown field PUT status = %d, want 422 (%s)", rec.Code, rec.Body.String())
	}

	// Invalid UTF-8 bytes in JSON body -> 400.
	badUTF8 := "{\"instructions\":\"\xff\xfe\"}"
	if rec := do(http.MethodPut, "/api/v1/sessions/session-1/instructions", badUTF8, "application/json", true); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid UTF-8 PUT status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}

	// Body exceeding route limit -> 413.
	huge := `{"instructions":"` + strings.Repeat("a", maxPromptTextBodyBytes+1024) + `"}`
	if rec := do(http.MethodPut, "/api/v1/sessions/session-1/instructions", huge, "application/json", true); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("huge body PUT status = %d, want 413 (%s)", rec.Code, rec.Body.String())
	}

	// DELETE with JSON body {"restart": true} sets restart=true.
	rec := do(http.MethodDelete, "/api/v1/sessions/session-1/instructions", `{"restart":true}`, "application/json", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE with JSON body status = %d: %s", rec.Code, rec.Body.String())
	}
	var got SessionInstructionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.Restarted || got.Instructions != nil {
		t.Fatalf("DELETE with JSON body response = %+v, want restarted=true instructions=nil", got)
	}

	// Backend RefusalPrecondition (e.g. stopped session or busy turn) -> 409 Conflict.
	backend.setErr = core.RefusalPrecondition("session is not running")
	rec = do(http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"orders","restart":true}`, "application/json", true)
	if rec.Code != http.StatusConflict {
		t.Fatalf("precondition refusal PUT status = %d, want 409 (%s)", rec.Code, rec.Body.String())
	}
}

// Reproduces Defect #6b: POST /api/v1/actions with ControllerActionNew does not validate
// standing_instructions in validateNewAction, allowing empty/oversized values past HTTP 400 validation.
func TestStandingCheckActionsNewValidatesStandingInstructions(t *testing.T) {
	backend := newInstructionsFakeBackend()
	app, srv := instructionsTestApp(t, backend, func(snapshot *ViewerSnapshot) {})

	body, err := json.Marshal(map[string]any{
		"action":                "new",
		"profile_id":            "codex-1",
		"target_id":             "podman",
		"bundle_id":             "hel",
		"standing_instructions": "   ",
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/actions", strings.NewReader(string(body)))
	req.Header.Set("Authorization", "Bearer test-api-token")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.ServeHTTP(rec, req)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	forwarded := make(chan ControllerRequest, 1)
	go func() {
		if action, ok := srv.actions.Recv(ctx); ok {
			forwarded <- action
		}
	}()
	select {
	case actionReq := <-forwarded:
		actionReq.Reply.Send(acceptedSession("should-have-been-rejected"))
		<-done
		t.Fatalf("DEFECT: POST /api/v1/actions forwarded blank standing_instructions to controller instead of rejecting with 400 (got status %d)", rec.Code)
	case <-done:
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("DEFECT: POST /api/v1/actions with blank standing_instructions status = %d, want 400 (%s)", rec.Code, rec.Body.String())
		}
	}
}
