// Fork feature: daemon runtime and API backend support for per-session
// standing instructions (agent-face #186).

package daemon

import (
	"context"
	"strings"

	"github.com/BrokkAi/mjolnir/go/internal/controller"
	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/server"
)

// GetSessionInstructions reads a session's stored standing instructions sidecar.
func (r *RuntimeState) GetSessionInstructions(ctx context.Context, sessionID string) (*string, error) {
	current := withOwner(r, func(owner *runtimeStateOwner) controller.Controller {
		held := owner.controller()
		return controller.Controller{Config: held.Config, State: held.State}
	})
	return apiBlocking(ctx, "read session standing instructions", func() (*string, error) {
		return current.GetSessionStandingInstructions(sessionID)
	})
}

// SetSessionInstructions updates or clears a top-level session's standing
// instructions, optionally restarting its live harness in place.
func (r *RuntimeState) SetSessionInstructions(ctx context.Context, sessionID string, instructions *string, restart bool) (controller.StandingInstructionsResult, error) {
	foreground, refusal := r.sessionGate().TryEnterForeground(sessionID, "update standing instructions", core.LifecycleOriginPerson)
	if refusal != nil {
		return controller.StandingInstructionsResult{}, core.RefusalPreconditionf(
			"Session is busy: %s", strings.Join(refusal.Holders, ", "),
		)
	}
	defer foreground.Release()

	loaded, err := blocking(ctx, controller.ControllerLoad)
	if err != nil {
		return controller.StandingInstructionsResult{}, err
	}
	admission := foreground.Admission()
	defer admission.Release()
	return loaded.SetSessionStandingInstructions(
		ctx,
		&admission,
		sessionID,
		instructions,
		restart,
		core.ProcessExecutor{},
		&r.sessionManager,
	)
}

func (a *ApiBackend) GetSessionInstructions(ctx context.Context, sessionID string) (*string, error) {
	return a.exports.GetSessionInstructions(ctx, sessionID)
}

func (a *ApiBackend) SetSessionInstructions(ctx context.Context, sessionID string, instructions *string, restart bool) (server.SessionInstructionsResult, error) {
	result, err := a.exports.SetSessionInstructions(ctx, sessionID, instructions, restart)
	if err != nil {
		return server.SessionInstructionsResult{}, err
	}
	return server.SessionInstructionsResult{
		Instructions: result.Instructions,
		Restarted:    result.Restarted,
	}, nil
}
