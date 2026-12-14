package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

type instructionsFakeBackend struct {
	*FakeBackend
	mu           sync.Mutex
	instructions map[string]string
	lastRestart  bool
	setErr       error
}

func newInstructionsFakeBackend() *instructionsFakeBackend {
	return &instructionsFakeBackend{
		FakeBackend:  &FakeBackend{},
		instructions: map[string]string{},
	}
}

func (f *instructionsFakeBackend) GetSessionInstructions(_ context.Context, sessionID string) (*string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if text, ok := f.instructions[sessionID]; ok {
		copied := text
		return &copied, nil
	}
	return nil, nil
}

func (f *instructionsFakeBackend) SetSessionInstructions(_ context.Context, sessionID string, instructions *string, restart bool) (SessionInstructionsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastRestart = restart
	if f.setErr != nil {
		return SessionInstructionsResult{}, f.setErr
	}
	if instructions == nil {
		delete(f.instructions, sessionID)
		return SessionInstructionsResult{Instructions: nil, Restarted: restart}, nil
	}
	f.instructions[sessionID] = *instructions
	copied := *instructions
	return SessionInstructionsResult{Instructions: &copied, Restarted: restart}, nil
}

func instructionsTestApp(t *testing.T, backend *instructionsFakeBackend, adjust func(*ViewerSnapshot)) (http.Handler, *testServer) {
	t.Helper()
	srv := apiOptionsWithClientState(t, backend.FakeBackend, adjust, absentPreferencesPath(t), nil)
	srv.options.subagent = backend
	return serve(srv.options), srv
}

func TestStartSessionForwardsStandingInstructionsAndEnforcesLimit(t *testing.T) {
	backend := newInstructionsFakeBackend()
	app, srv := instructionsTestApp(t, backend, func(snapshot *ViewerSnapshot) {})

	orders := "You change nothing by your own hand."
	body, err := json.Marshal(map[string]any{
		"profile_id":            "codex-1",
		"target_id":             "podman",
		"bundle_id":             "hel",
		"standing_instructions": orders,
	})
	if err != nil {
		t.Fatal(err)
	}
	pending, req := startSessionAwaitingAction(t, app, srv, string(body))
	action := requireNewAction(t, req)
	if action.StandingInstructions == nil || *action.StandingInstructions != orders {
		t.Fatalf("ControllerActionNew.StandingInstructions = %v, want %q", action.StandingInstructions, orders)
	}
	req.Reply.Send(acceptedSession("session-orders-1"))
	resp := pending.Await(t)
	if resp.Code != http.StatusCreated {
		t.Fatalf("status = %d, body = %s", resp.Code, resp.Body.String())
	}

	// Oversized standing instructions are rejected with 400 Bad Request.
	tooBig := strings.Repeat("a", core.MaxStandingInstructionsBytes+1)
	oversized, err := json.Marshal(map[string]any{
		"profile_id":            "codex-1",
		"target_id":             "podman",
		"bundle_id":             "hel",
		"standing_instructions": tooBig,
	})
	if err != nil {
		t.Fatal(err)
	}
	resp = startRequest(app, string(oversized))
	if resp.Code != http.StatusBadRequest {
		t.Fatalf("oversized status = %d, want 400 (%s)", resp.Code, resp.Body.String())
	}
}

func TestSessionInstructionsRoutesCRUDValidationAndSubagentRefusal(t *testing.T) {
	backend := newInstructionsFakeBackend()
	app, _ := instructionsTestApp(t, backend, func(snapshot *ViewerSnapshot) {
		child := *firstSession(snapshot)
		child.ID = "child-1"
		child.isSubagentSession = true
		snapshot.Sessions.Push(child)
	})

	do := func(method, path string, body string, authed bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if authed {
			req.Header.Set("Authorization", "Bearer test-api-token")
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, req)
		return rec
	}

	// Auth required.
	if rec := do(http.MethodGet, "/api/v1/sessions/session-1/instructions", "", false); rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthed GET status = %d, want 401", rec.Code)
	}
	// Unknown session -> 404.
	if rec := do(http.MethodGet, "/api/v1/sessions/no-such/instructions", "", true); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown GET status = %d, want 404", rec.Code)
	}

	// Initial GET returns null instructions.
	rec := do(http.MethodGet, "/api/v1/sessions/session-1/instructions", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("initial GET status = %d: %s", rec.Code, rec.Body.String())
	}
	var got SessionInstructionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.SessionID != "session-1" || got.Instructions != nil {
		t.Fatalf("initial GET = %+v", got)
	}

	// Empty and oversized PUT are rejected with 400.
	if rec := do(http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"   "}`, true); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty PUT status = %d, want 400", rec.Code)
	}
	oversizedBody, _ := json.Marshal(SetSessionInstructionsRequest{Instructions: strings.Repeat("x", core.MaxStandingInstructionsBytes+1)})
	if rec := do(http.MethodPut, "/api/v1/sessions/session-1/instructions", string(oversizedBody), true); rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized PUT status = %d, want 400", rec.Code)
	}

	// Sub-agent PUT and DELETE are refused with 409 Conflict.
	if rec := do(http.MethodPut, "/api/v1/sessions/child-1/instructions", `{"instructions":"orders"}`, true); rec.Code != http.StatusConflict {
		t.Fatalf("child PUT status = %d, want 409 (%s)", rec.Code, rec.Body.String())
	}
	if rec := do(http.MethodDelete, "/api/v1/sessions/child-1/instructions", "", true); rec.Code != http.StatusConflict {
		t.Fatalf("child DELETE status = %d, want 409 (%s)", rec.Code, rec.Body.String())
	}

	// PUT without restart.
	rec = do(http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"Stand watch."}`, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d: %s", rec.Code, rec.Body.String())
	}
	got = SessionInstructionsResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Instructions == nil || *got.Instructions != "Stand watch." || got.Restarted {
		t.Fatalf("PUT response = %+v", got)
	}

	// GET returns updated instructions.
	rec = do(http.MethodGet, "/api/v1/sessions/session-1/instructions", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d: %s", rec.Code, rec.Body.String())
	}
	got = SessionInstructionsResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Instructions == nil || *got.Instructions != "Stand watch." {
		t.Fatalf("GET after PUT = %+v", got)
	}

	// PUT with restart=true.
	rec = do(http.MethodPut, "/api/v1/sessions/session-1/instructions", `{"instructions":"Stand watch v2.","restart":true}`, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT restart status = %d: %s", rec.Code, rec.Body.String())
	}
	got = SessionInstructionsResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Instructions == nil || *got.Instructions != "Stand watch v2." || !got.Restarted {
		t.Fatalf("PUT restart response = %+v", got)
	}

	// DELETE with ?restart=true.
	rec = do(http.MethodDelete, "/api/v1/sessions/session-1/instructions?restart=true", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE status = %d: %s", rec.Code, rec.Body.String())
	}
	got = SessionInstructionsResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Instructions != nil || !got.Restarted {
		t.Fatalf("DELETE response = %+v", got)
	}

	// GET returns null again.
	rec = do(http.MethodGet, "/api/v1/sessions/session-1/instructions", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("final GET status = %d: %s", rec.Code, rec.Body.String())
	}
	got = SessionInstructionsResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Instructions != nil {
		t.Fatalf("final GET = %+v, want nil instructions", got)
	}
}

func TestMoveSessionRouteRejectsReservedInstructionsReloadPrefix(t *testing.T) {
	recorded := &dashboardRecorder{profileBackend: &profileBackend{}}
	backend := &FakeBackend{dashboardBackend: recorded}
	srv := apiOptionsWithClientState(t, backend, nil, absentPreferencesPath(t), nil)
	srv.options.SetLoopbackToken("terminal-token")
	app := serve(srv.options)

	profile, target := "codex-1", "podman"
	payload, err := json.Marshal(core.MoveSessionRequest{
		Preparation: core.MovePreparation{
			InPlace: true,
			Selection: core.MoveSelection{
				SessionID:        "session-1",
				ProfileID:        &profile,
				TargetTemplateID: &target,
			},
			SourceProfileID:        "codex-1",
			SourceTargetTemplateID: "podman",
			Fingerprint:            "fp-1",
			OperationID:            core.InstructionsReloadOperationPrefix + "-spoofed",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/sessions/session-1/lifecycle/move", strings.NewReader(string(payload)))
	req.Header.Set("Authorization", "Bearer terminal-token")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	app.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /api/v1/sessions/session-1/lifecycle/move with reserved prefix status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "reserved") {
		t.Fatalf("unexpected 400 body: %s", rec.Body.String())
	}
	if calls := recorded.calls.All(); len(calls) != 0 {
		t.Fatalf("refused move reached backend: %v", calls)
	}
}
