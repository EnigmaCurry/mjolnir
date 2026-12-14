// Fork feature: per-session standing instructions (agent-face #186).
//
// Standing instructions are stored as a per-session sidecar file under
// `<data_dir>/sessions/<session_id>/standing-instructions.md` (mode 0600,
// atomic write) rather than a SQLite column so the fork adds no schema
// migration that would collide with upstream's migration numbering.

package core

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// MaxStandingInstructionsBytes caps per-session standing instructions at 64 KiB
// so every harness (including DSH's 1 MiB staged instruction limit and ACP
// frame budgets) can deliver them reliably.
const MaxStandingInstructionsBytes = 64 * 1024

// SessionStandingInstructionsFile is the sidecar filename inside a session's
// data directory (`<data_dir>/sessions/<session_id>/standing-instructions.md`).
const SessionStandingInstructionsFile = "standing-instructions.md"

// InstructionsReloadOperationPrefix is the operation ID prefix used by in-place
// standing instructions reloads so orphaned-hold classification distinguishes
// them from Move-owned holds without relying on a SQLite MoveOperation row.
const InstructionsReloadOperationPrefix = "instructions-reload"

// IsInstructionsReloadOperationID reports whether operationID belongs to a
// standing-instructions in-place reload rather than an in-place Move.
func IsInstructionsReloadOperationID(operationID string) bool {
	return strings.HasPrefix(operationID, InstructionsReloadOperationPrefix+"-")
}

// StandingInstructionsHeading introduces the session's standing orders inside
// composed system instructions for top-level sessions.
const StandingInstructionsHeading = "## Session standing instructions\n\n" +
	"The following are the user's standing orders for this session. " +
	"Where they are stricter than the Delegation policy or other default instructions, " +
	"follow these standing orders."

// ValidateStandingInstructions checks that text is non-empty valid UTF-8
// within MaxStandingInstructionsBytes.
func ValidateStandingInstructions(text string) error {
	if !utf8.ValidString(text) {
		return errors.New("standing instructions must be valid UTF-8")
	}
	if len(text) > MaxStandingInstructionsBytes {
		return fmt.Errorf("standing instructions exceed %d-byte limit (%d bytes)", MaxStandingInstructionsBytes, len(text))
	}
	if strings.TrimSpace(text) == "" {
		return errors.New("standing instructions must not be empty")
	}
	return nil
}

// FormatStandingInstructionsSection wraps a session's standing orders with
// StandingInstructionsHeading for inclusion at the end of core.Compose.
func FormatStandingInstructionsSection(text string) string {
	return StandingInstructionsHeading + "\n\n" + text
}

// ReadSessionStandingInstructions reads the standing instructions sidecar for
// sessionID from the current data layout, returning (nil, nil) when none is set.
func ReadSessionStandingInstructions(sessionID string) (*string, error) {
	return ReadSessionStandingInstructionsAt(CurrentDataLayout(), sessionID)
}

func corruptStandingInstructionsError(sessionID, path string, reason error) error {
	return fmt.Errorf(
		"corrupt standing instructions file %s for session %s: %w; run `mj instructions clear --session %s` to remove it or `mj instructions set --session %s --file <path>` to replace it",
		path, sessionID, reason, sessionID, sessionID,
	)
}

// ReadSessionStandingInstructionsAt reads the standing instructions sidecar for
// sessionID from layout, returning (nil, nil) when none is set.
//
// Reads are bounded to MaxStandingInstructionsBytes + 1 bytes and non-regular
// files (including symlinks, FIFOs, devices, and directories) are rejected
// before opening so a corrupt sidecar cannot stall or exhaust daemon memory.
func ReadSessionStandingInstructionsAt(layout DataLayout, sessionID string) (*string, error) {
	if err := ValidateID("session", sessionID); err != nil {
		return nil, err
	}
	path := layout.SessionStandingInstructions(sessionID)
	lstatInfo, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read standing instructions %s for session %s: %w", path, sessionID, err)
	}
	if !lstatInfo.Mode().IsRegular() {
		return nil, corruptStandingInstructionsError(sessionID, path, fmt.Errorf("sidecar is not a regular file (%s)", lstatInfo.Mode()))
	}
	if lstatInfo.Size() > MaxStandingInstructionsBytes {
		return nil, corruptStandingInstructionsError(sessionID, path, fmt.Errorf("standing instructions exceed %d-byte limit (%d bytes)", MaxStandingInstructionsBytes, lstatInfo.Size()))
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read standing instructions %s for session %s: %w", path, sessionID, err)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat standing instructions %s for session %s: %w", path, sessionID, err)
	}
	if !info.Mode().IsRegular() {
		return nil, corruptStandingInstructionsError(sessionID, path, fmt.Errorf("sidecar is not a regular file (%s)", info.Mode()))
	}
	if info.Size() > MaxStandingInstructionsBytes {
		return nil, corruptStandingInstructionsError(sessionID, path, fmt.Errorf("standing instructions exceed %d-byte limit (%d bytes)", MaxStandingInstructionsBytes, info.Size()))
	}
	body, err := io.ReadAll(io.LimitReader(file, MaxStandingInstructionsBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read standing instructions %s for session %s: %w", path, sessionID, err)
	}
	if len(body) > MaxStandingInstructionsBytes {
		return nil, corruptStandingInstructionsError(sessionID, path, fmt.Errorf("standing instructions exceed %d-byte limit", MaxStandingInstructionsBytes))
	}
	if !utf8.Valid(body) {
		return nil, corruptStandingInstructionsError(sessionID, path, errors.New("standing instructions must be valid UTF-8"))
	}
	text := string(body)
	if err := ValidateStandingInstructions(text); err != nil {
		return nil, corruptStandingInstructionsError(sessionID, path, err)
	}
	return &text, nil
}

// WriteSessionStandingInstructions atomically writes the standing instructions
// sidecar for sessionID (mode 0600) in the current data layout.
func WriteSessionStandingInstructions(sessionID string, text string) error {
	return WriteSessionStandingInstructionsAt(CurrentDataLayout(), sessionID, text)
}

// WriteSessionStandingInstructionsAt atomically writes the standing instructions
// sidecar for sessionID (mode 0600) under layout.
func WriteSessionStandingInstructionsAt(layout DataLayout, sessionID string, text string) error {
	if err := ValidateID("session", sessionID); err != nil {
		return err
	}
	if err := ValidateStandingInstructions(text); err != nil {
		return err
	}
	path := layout.SessionStandingInstructions(sessionID)
	if err := CreateOwnerOnlyDirectory(filepath.Dir(path)); err != nil {
		return err
	}
	return AtomicWrite(path, []byte(text))
}

// RemoveSessionStandingInstructions removes the standing instructions sidecar
// for sessionID in the current data layout. A missing file is not an error.
func RemoveSessionStandingInstructions(sessionID string) error {
	return RemoveSessionStandingInstructionsAt(CurrentDataLayout(), sessionID)
}

// RemoveSessionStandingInstructionsAt removes the standing instructions sidecar
// for sessionID under layout. A missing file is not an error.
func RemoveSessionStandingInstructionsAt(layout DataLayout, sessionID string) error {
	if err := ValidateID("session", sessionID); err != nil {
		return err
	}
	path := layout.SessionStandingInstructions(sessionID)
	err := os.Remove(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("remove standing instructions for session %s: %w", sessionID, err)
	}
	if err := SyncDirectory(filepath.Dir(path)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
