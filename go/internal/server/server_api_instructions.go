// Fork feature: HTTP API routes for per-session standing instructions
// (`GET`, `PUT`, `DELETE /api/v1/sessions/{session_id}/instructions`).

package server

import (
	"context"
	"net/http"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

// SessionInstructionsResult is the backend's answer after setting or clearing
// a session's standing instructions.
type SessionInstructionsResult struct {
	Instructions *string
	Restarted    bool
}

// SetSessionInstructionsRequest is the JSON body of
// `PUT /api/v1/sessions/{session_id}/instructions`.
type SetSessionInstructionsRequest struct {
	Instructions string `json:"instructions"`
	Restart      bool   `json:"restart,omitempty" serde:"default"`
}

// ClearSessionInstructionsRequest is the optional JSON body of
// `DELETE /api/v1/sessions/{session_id}/instructions`.
type ClearSessionInstructionsRequest struct {
	Restart bool `json:"restart,omitempty" serde:"default"`
}

// clearSessionInstructionsQuery is the optional query of
// `DELETE /api/v1/sessions/{session_id}/instructions`.
type clearSessionInstructionsQuery struct {
	Restart bool `json:"restart" serde:"default"`
}

// SessionInstructionsResponse answers GET, PUT, and DELETE on
// `/api/v1/sessions/{session_id}/instructions`.
type SessionInstructionsResponse struct {
	SessionID    string  `json:"session_id"`
	Instructions *string `json:"instructions"`
	Restarted    bool    `json:"restarted,omitempty"`
}

// getSessionInstructions handles `GET /api/v1/sessions/{session_id}/instructions`.
func getSessionInstructions(ctx context.Context, state *serverState, r *http.Request) (*Response, error) {
	sessionID := r.PathValue("session_id")
	if err := validatePublicID(sessionID); err != nil {
		return nil, err
	}
	{
		snapshot := state.snapshotRx.Borrow()
		if _, err := requireSessionRecord(&snapshot, sessionID); err != nil {
			return nil, err
		}
	}
	b, err := backend(state)
	if err != nil {
		return nil, err
	}
	instructions, err := b.GetSessionInstructions(ctx, sessionID)
	if err != nil {
		return nil, ApiFailureFromError(ctx, err)
	}
	return JSONResponse(http.StatusOK, SessionInstructionsResponse{
		SessionID:    sessionID,
		Instructions: instructions,
	}), nil
}

// setSessionInstructions handles `PUT /api/v1/sessions/{session_id}/instructions`.
func setSessionInstructions(ctx context.Context, state *serverState, r *http.Request) (*Response, error) {
	sessionID := r.PathValue("session_id")
	if err := validatePublicID(sessionID); err != nil {
		return nil, err
	}
	request, err := ExtractJSON[SetSessionInstructionsRequest](r, true)
	if err != nil {
		return nil, err
	}
	if err := core.ValidateStandingInstructions(request.Instructions); err != nil {
		return nil, ApiFailureBadRequest(err.Error())
	}
	{
		snapshot := state.snapshotRx.Borrow()
		record, err := requireSessionRecord(&snapshot, sessionID)
		if err != nil {
			return nil, err
		}
		if record.isSubagentSession {
			return nil, ApiFailureConflictf("standing instructions cannot be set on a sub-agent or child session")
		}
	}
	b, err := backend(state)
	if err != nil {
		return nil, err
	}
	text := request.Instructions
	result, err := runAdmittedMutation(ctx, state, "set session standing instructions (HTTP)", func(ctx context.Context) (SessionInstructionsResult, error) {
		return b.SetSessionInstructions(ctx, sessionID, &text, request.Restart)
	})
	if err != nil {
		return nil, err
	}
	return JSONResponse(http.StatusOK, SessionInstructionsResponse{
		SessionID:    sessionID,
		Instructions: result.Instructions,
		Restarted:    result.Restarted,
	}), nil
}

// clearSessionInstructions handles `DELETE /api/v1/sessions/{session_id}/instructions`.
func clearSessionInstructions(ctx context.Context, state *serverState, r *http.Request) (*Response, error) {
	sessionID := r.PathValue("session_id")
	if err := validatePublicID(sessionID); err != nil {
		return nil, err
	}
	query, err := ExtractQuery[clearSessionInstructionsQuery](r, true)
	if err != nil {
		return nil, err
	}
	body, err := ExtractOptionalJSON[ClearSessionInstructionsRequest](r, true)
	if err != nil {
		return nil, err
	}
	restart := query.Restart || (body != nil && body.Restart)
	{
		snapshot := state.snapshotRx.Borrow()
		record, err := requireSessionRecord(&snapshot, sessionID)
		if err != nil {
			return nil, err
		}
		if record.isSubagentSession {
			return nil, ApiFailureConflictf("standing instructions cannot be set on a sub-agent or child session")
		}
	}
	b, err := backend(state)
	if err != nil {
		return nil, err
	}
	result, err := runAdmittedMutation(ctx, state, "clear session standing instructions (HTTP)", func(ctx context.Context) (SessionInstructionsResult, error) {
		return b.SetSessionInstructions(ctx, sessionID, nil, restart)
	})
	if err != nil {
		return nil, err
	}
	return JSONResponse(http.StatusOK, SessionInstructionsResponse{
		SessionID:    sessionID,
		Instructions: nil,
		Restarted:    result.Restarted,
	}), nil
}
