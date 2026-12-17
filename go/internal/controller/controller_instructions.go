// Fork feature: per-session standing instructions (agent-face #186).
//
// Reads, updates, and clears a top-level session's standing instructions
// sidecar file, and optionally restarts the running harness in place through
// the worker's staged reload mechanism (`RelayRequestRestartHarnessInPlace`)
// without cancelling an active turn.

package controller

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/sessionruntime"
	"github.com/BrokkAi/mjolnir/go/internal/store"
	"github.com/BrokkAi/mjolnir/go/internal/targets"
	"github.com/BrokkAi/mjolnir/go/internal/workerstaging"
)

// StandingInstructionsResult reports the stored standing instructions after a
// set or clear operation and whether the live harness was restarted in place.
type StandingInstructionsResult struct {
	Instructions *string
	Restarted    bool
}

// GetSessionStandingInstructions returns the stored standing instructions for
// sessionID, or (nil, nil) when none are set.
func (c *Controller) GetSessionStandingInstructions(sessionID string) (*string, error) {
	if c.State.Sessions.GetShared(sessionID) == nil {
		return nil, fmt.Errorf("unknown session %s", sessionID)
	}
	return core.ReadSessionStandingInstructions(sessionID)
}

// SetSessionStandingInstructions updates (when instructions != nil) or clears
// (when instructions == nil) a top-level session's standing instructions.
//
// Sub-agent and child sessions are refused. When restart is true, the live
// harness bridge is restarted in place using staged reload while the worker
// process and conversation remain intact; if a turn or other active work is in
// progress, the call refuses without cancelling it and leaves the stored
// instructions unchanged.
func (c *Controller) SetSessionStandingInstructions(
	ctx context.Context,
	admission *core.SessionAdmission,
	sessionID string,
	instructions *string,
	restart bool,
	executor core.CommandExecutor,
	manager *sessionruntime.SessionManagerControl,
) (StandingInstructionsResult, error) {
	session := c.State.Sessions.GetShared(sessionID)
	if session == nil {
		return StandingInstructionsResult{}, fmt.Errorf("unknown session %s", sessionID)
	}
	if c.State.Subagents.ContainsKey(sessionID) {
		return StandingInstructionsResult{}, core.RefusalPrecondition("standing instructions cannot be set on a sub-agent or child session")
	}
	if sub, err := store.LoadSubagent(sessionID); err != nil {
		return StandingInstructionsResult{}, err
	} else if sub != nil {
		return StandingInstructionsResult{}, core.RefusalPrecondition("standing instructions cannot be set on a sub-agent or child session")
	}
	if instructions != nil {
		if err := core.ValidateStandingInstructions(*instructions); err != nil {
			return StandingInstructionsResult{}, core.RefusalPrecondition(err.Error())
		}
	}

	writeOrClear := func(value *string) error {
		if value == nil {
			return core.RemoveSessionStandingInstructions(sessionID)
		}
		return core.WriteSessionStandingInstructions(sessionID, *value)
	}

	if !restart {
		if err := writeOrClear(instructions); err != nil {
			return StandingInstructionsResult{}, err
		}
		return StandingInstructionsResult{
			Instructions: cloneInstructionsPtr(instructions),
			Restarted:    false,
		}, nil
	}

	if (session.State != core.SessionStateRunning && session.State != core.SessionStateDisconnected) || session.Target == nil {
		return StandingInstructionsResult{}, core.RefusalPreconditionf(
			"session %s is not running; omit --restart to update stored instructions for its next start",
			sessionID,
		)
	}
	if manager == nil {
		return StandingInstructionsResult{}, core.RefusalPrecondition("live session manager is unavailable for in-place harness restart")
	}
	backend, err := targets.BackendLocator(session.Target, session, &c.Config)
	if err != nil {
		return StandingInstructionsResult{}, err
	}
	if backend.HostOS().IsWindows() {
		return StandingInstructionsResult{}, core.RefusalPrecondition("in-place harness restart is not supported on Windows targets; omit --restart to apply standing instructions on the next start")
	}
	workerRoot, err := core.WorkerRoot(&backend, sessionID)
	if err != nil {
		return StandingInstructionsResult{}, err
	}
	if moveOp, err := store.LoadMoveOperation(sessionID); err != nil {
		return StandingInstructionsResult{}, err
	} else if moveOp != nil && moveOp.HoldsSourceEnvironment() {
		return StandingInstructionsResult{}, core.RefusalPrecondition("a Move still owns this session; wait for it to finish before restarting the harness")
	}
	if owned, err := store.ContainerUpgradeOwnsTarget(sessionID); err != nil {
		return StandingInstructionsResult{}, err
	} else if owned {
		return StandingInstructionsResult{}, core.RefusalPrecondition("a container upgrade owns this session; wait for it to finish before restarting the harness")
	}

	owner, err := store.WorkerPermitAcquire(ctx, sessionID, admission)
	if err != nil {
		return StandingInstructionsResult{}, err
	}
	defer owner.Release()
	if err := owner.VerifyTarget(session.Target); err != nil {
		return StandingInstructionsResult{}, err
	}

	handle, err := manager.WaitForSession(ctx, sessionID, upgradeLeaseTimeout)
	if err != nil {
		if ctx.Err() != nil {
			return StandingInstructionsResult{}, ctx.Err()
		}
		return StandingInstructionsResult{}, core.RefusalPreconditionf(
			"session %s has no live worker connection (%v); omit --restart to update stored instructions for its next start",
			sessionID, err,
		)
	}
	lease, err := handle.LeaseConnection(ctx, admission)
	if err != nil {
		if ctx.Err() != nil {
			return StandingInstructionsResult{}, ctx.Err()
		}
		if _, ok := core.RefusalOf(err); ok {
			return StandingInstructionsResult{}, err
		}
		return StandingInstructionsResult{}, core.RefusalPreconditionf(
			"session %s has no live worker connection (%v); omit --restart to update stored instructions for its next start",
			sessionID, err,
		)
	}
	keepConnection := true
	defer func() {
		if keepConnection {
			lease.Release()
		} else {
			lease.Close()
		}
	}()

	conn := lease.ConnectionMut()
	if !workerRunsInstalledBuild(conn.Client.WorkerBuild(), core.WorkerBuildID()) {
		return StandingInstructionsResult{}, core.RefusalPreconditionf(
			"session %s is running an older worker build that predates standing instructions; run `mj restart --session %s` to upgrade the worker and apply stored instructions (or omit --restart to store them first)",
			sessionID, sessionID,
		)
	}
	protocolVersion := conn.ProtocolVersion()
	if protocolVersion < core.RelayStagedInPlaceReloadProtocol {
		return StandingInstructionsResult{}, core.RefusalPreconditionf(
			"this session's worker does not support in-place harness restart; run `mj restart --session %s` to upgrade the worker first or omit --restart",
			sessionID,
		)
	}
	storeID := conn.Operational.Get().StoreID
	if storeID == nil {
		return StandingInstructionsResult{}, core.RefusalPrecondition(
			"this session's worker does not expose a durable store_id; omit --restart to apply standing instructions on the next start",
		)
	}
	expectedStoreID := *storeID

	// Clean up any orphaned instructions-reload hold left by an earlier
	// interrupted or timed-out call before acquiring a fresh hold.
	if existing := conn.Operational.Get().InPlaceMoveHold; existing != nil && core.IsInstructionsReloadOperationID(existing.OperationID) {
		if existing.ReloadPhase != nil && existing.ReloadPhase.Phase == core.InPlaceReloadPhaseCommitted {
			return StandingInstructionsResult{}, core.RefusalPrecondition(
				"a previous standing instructions harness restart is still in progress; retry shortly",
			)
		}
		if err := conn.Client.ReleaseInPlaceMoveDispatchChecked(ctx, existing.OperationID, expectedStoreID, nil); err != nil {
			var rejected *sessionruntime.RelayRejected
			if errors.As(err, &rejected) {
				if _, inProgress := rejected.Err.Detail.(core.RelayErrorDetailReloadInProgress); inProgress {
					return StandingInstructionsResult{}, core.RefusalPrecondition(
						"a previous standing instructions harness restart is still in progress; retry shortly",
					)
				}
				return StandingInstructionsResult{}, core.RefusalPreconditionf(
					"cannot clear previous standing instructions reload hold: %s", rejected.Err.Message,
				)
			}
			keepConnection = false
			return StandingInstructionsResult{}, fmt.Errorf("release previous standing instructions reload hold: %w", err)
		}
	}

	opID, err := core.NewCommandID(core.InstructionsReloadOperationPrefix)
	if err != nil {
		return StandingInstructionsResult{}, err
	}
	candidateID, err := core.NewCommandID("reload-candidate")
	if err != nil {
		return StandingInstructionsResult{}, err
	}

	if _, err := conn.Client.HoldInPlaceMoveDispatch(ctx, opID, expectedStoreID); err != nil {
		var rejected *sessionruntime.RelayRejected
		if errors.As(err, &rejected) {
			if rejected.Err.Code == core.RelayErrorCodeInvalidState {
				return StandingInstructionsResult{}, core.RefusalPreconditionf(
					"cannot hold worker dispatch for standing instructions reload: %s", rejected.Err.Message,
				)
			}
		} else {
			keepConnection = false
		}
		return StandingInstructionsResult{}, fmt.Errorf("hold worker dispatch for standing instructions reload: %w", err)
	}
	holdActive := true
	preCommitExpected := false
	releaseHold := func(expectedRestarted *bool) error {
		if !holdActive {
			return nil
		}
		holdActive = false
		releaseCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return conn.Client.ReleaseInPlaceMoveDispatchChecked(releaseCtx, opID, expectedStoreID, expectedRestarted)
	}
	defer func() {
		if holdActive {
			if err := releaseHold(&preCommitExpected); err != nil {
				keepConnection = false
				slog.Warn("could not release worker dispatch hold after standing instructions reload error",
					"session_id", sessionID, "operation_id", opID, "error", err)
			}
		}
	}()

	operational, err := conn.Client.Status(ctx)
	if err != nil {
		var rejected *sessionruntime.RelayRejected
		if !errors.As(err, &rejected) {
			keepConnection = false
		}
		return StandingInstructionsResult{}, err
	}
	if inPlaceRestartBlockedByWork(&operational) {
		if err := releaseHold(&preCommitExpected); err != nil {
			keepConnection = false
		}
		return StandingInstructionsResult{}, core.RefusalPrecondition(
			"cannot restart harness while a turn or active work is in progress; wait for it to finish or omit --restart",
		)
	}

	// Read any valid previous sidecar for pre-commit rollback. A corrupt sidecar
	// on disk must never block set or clear from replacing or removing it.
	previousInstructions, previousErr := core.ReadSessionStandingInstructions(sessionID)
	previousValid := previousErr == nil
	if previousErr != nil {
		slog.Warn("existing standing instructions sidecar is corrupt; replacing or clearing it",
			"session_id", sessionID, "error", previousErr)
	}
	if err := writeOrClear(instructions); err != nil {
		return StandingInstructionsResult{}, err
	}
	rollbackSidecar := func() {
		if !previousValid {
			return
		}
		if rollbackErr := writeOrClear(previousInstructions); rollbackErr != nil {
			slog.Warn("could not roll back standing instructions sidecar after failed reload",
				"session_id", sessionID, "error", rollbackErr)
		}
	}

	previousSession := *c.State.Sessions.Index(sessionID)
	if operational.NativeSessionID != nil {
		copied := *operational.NativeSessionID
		c.State.Sessions.IndexMut(sessionID).NativeSessionID = &copied
	}
	defer func() {
		c.State.Sessions.Insert(sessionID, previousSession)
	}()

	if _, err := c.prepareWorkerFilesFor(
		owner.ScopeBlocking(ctx),
		sessionID,
		&backend,
		workerRoot,
		executor,
		workerstaging.WorkerFilePreparation{
			Kind:            workerstaging.WorkerFilePreparationStageCandidate,
			OperationID:     opID,
			ExpectedStoreID: expectedStoreID,
			CandidateID:     candidateID,
			WorkerProtocol:  protocolVersion,
		},
		workerstaging.LaunchHistoryStored{},
	); err != nil {
		rollbackSidecar()
		_ = workerstaging.RemoveReloadCandidate(executor, &backend, workerRoot, candidateID)
		return StandingInstructionsResult{}, fmt.Errorf("stage standing instructions reload candidate: %w", err)
	}

	launchConfig, err := c.currentWorkerLaunchConfig(sessionID, &backend)
	if err != nil {
		rollbackSidecar()
		_ = workerstaging.RemoveReloadCandidate(executor, &backend, workerRoot, candidateID)
		return StandingInstructionsResult{}, fmt.Errorf("build launch config for standing instructions reload: %w", err)
	}

	if err := conn.Client.RestartHarnessInPlace(ctx, core.RelayRequestRestartHarnessInPlace{
		OperationID:     opID,
		ExpectedStoreID: expectedStoreID,
		LaunchConfig:    launchConfig,
		CandidateID:     &candidateID,
	}); err != nil {
		var rejected *sessionruntime.RelayRejected
		if errors.As(err, &rejected) {
			switch rejected.Err.Detail.(type) {
			case core.RelayErrorDetailReloadFailedAfterCommit:
				// The worker committed the new candidate before failing to start
				// the harness: keep the stored sidecar and release the hold with
				// expectedRestarted=nil so the worker does not remain held.
				if releaseErr := releaseHold(nil); releaseErr != nil {
					keepConnection = false
					slog.Warn("could not release worker dispatch hold after post-commit reload failure",
						"session_id", sessionID, "operation_id", opID, "error", releaseErr)
				}
				return StandingInstructionsResult{}, fmt.Errorf(
					"in-place harness restart failed after commit; standing instructions are stored and will apply at the next harness start: %w",
					err,
				)
			case core.RelayErrorDetailReloadInProgress:
				// The worker committed and is still starting the replacement harness.
				// Keep the stored sidecar and candidate; hand hold release ownership
				// to the session actor (which releases it once the committed reload
				// transitions out of Committed) so the hold is released exactly once.
				holdActive = false
				return StandingInstructionsResult{}, fmt.Errorf(
					"in-place harness restart outcome is unknown (reload still in progress); standing instructions are stored and will apply at the next harness start: %w",
					err,
				)
			case core.RelayErrorDetailDesynchronized,
				core.RelayErrorDetailElicitationNotPending,
				core.RelayErrorDetailStoreMismatch,
				nil:
				if rejected.Err.Code != core.RelayErrorCodeInternal {
					// Definite pre-commit rejection: restore previous sidecar, clean up
					// the staged candidate, and release the hold with expected=false.
					rollbackSidecar()
					_ = workerstaging.RemoveReloadCandidate(executor, &backend, workerRoot, candidateID)
					if releaseErr := releaseHold(&preCommitExpected); releaseErr != nil {
						keepConnection = false
						slog.Warn("could not release worker dispatch hold after pre-commit reload refusal",
							"session_id", sessionID, "operation_id", opID, "error", releaseErr)
					}
					if rejected.Err.Code == core.RelayErrorCodeInvalidState {
						return StandingInstructionsResult{}, core.RefusalPreconditionf(
							"cannot restart harness in place: %s", rejected.Err.Message,
						)
					}
					return StandingInstructionsResult{}, fmt.Errorf("restart harness in place: %w", err)
				}
			}
		}
		// Ambiguous / unknown outcome (timeout, context cancellation, EOF, transport
		// disconnect, or untyped internal error): keep the stored sidecar and
		// candidate, and release the hold with no harness expectation (nil). If
		// the connection is dead/abandoned or the worker is still in Committed,
		// drop this lease connection so the session actor reconnects and cleans
		// up the orphaned instructions-reload hold once startup finishes.
		if releaseErr := releaseHold(nil); releaseErr != nil {
			keepConnection = false
			slog.Warn("could not release worker dispatch hold after ambiguous reload error; session actor will release on reconnect",
				"session_id", sessionID, "operation_id", opID, "error", releaseErr)
		}
		return StandingInstructionsResult{}, fmt.Errorf(
			"in-place harness restart outcome is unknown; standing instructions are stored and will apply at the next harness start: %w",
			err,
		)
	}

	restartedExpected := true
	if err := releaseHold(&restartedExpected); err != nil {
		keepConnection = false
		return StandingInstructionsResult{}, fmt.Errorf("release worker dispatch hold after standing instructions reload: %w", err)
	}

	return StandingInstructionsResult{
		Instructions: cloneInstructionsPtr(instructions),
		Restarted:    true,
	}, nil
}

func cloneInstructionsPtr(value *string) *string {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}
