package core

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestStandingCheckR2WriteAndRemoveOverSymlinkDoNotFollowTarget(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink semantics")
	}
	layout := DataLayout{root: t.TempDir()}
	const sid = "sess-r2-symlink"
	sidecar := layout.SessionStandingInstructions(sid)
	if err := os.MkdirAll(filepath.Dir(sidecar), 0o700); err != nil {
		t.Fatalf("mkdir session dir: %v", err)
	}

	sentinel := filepath.Join(t.TempDir(), "sentinel.txt")
	if err := os.WriteFile(sentinel, []byte("untouched"), 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}
	if err := os.Symlink(sentinel, sidecar); err != nil {
		t.Fatalf("create symlink sidecar: %v", err)
	}

	// Reading a symlink sidecar must refuse it as non-regular.
	if _, err := ReadSessionStandingInstructionsAt(layout, sid); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("ReadSessionStandingInstructionsAt(symlink) err = %v, want non-regular refusal", err)
	}

	// Writing over a symlink must replace the link atomically without modifying the target.
	const orders = "Fresh orders replacing symlink."
	if err := WriteSessionStandingInstructionsAt(layout, sid, orders); err != nil {
		t.Fatalf("WriteSessionStandingInstructionsAt over symlink: %v", err)
	}
	lstat, err := os.Lstat(sidecar)
	if err != nil {
		t.Fatalf("lstat replaced sidecar: %v", err)
	}
	if !lstat.Mode().IsRegular() {
		t.Fatalf("replaced sidecar mode = %s, want regular file", lstat.Mode())
	}
	if perm := lstat.Mode().Perm(); perm != 0o600 {
		t.Fatalf("replaced sidecar perms = %#o, want 0600", perm)
	}
	gotSentinel, err := os.ReadFile(sentinel)
	if err != nil {
		t.Fatalf("read sentinel after write: %v", err)
	}
	if string(gotSentinel) != "untouched" {
		t.Fatalf("write followed symlink and modified sentinel: got %q", string(gotSentinel))
	}

	// Removing a symlink sidecar must unlink the link without touching the target.
	if err := os.Remove(sidecar); err != nil {
		t.Fatalf("remove regular sidecar: %v", err)
	}
	if err := os.Symlink(sentinel, sidecar); err != nil {
		t.Fatalf("re-create symlink sidecar: %v", err)
	}
	if err := RemoveSessionStandingInstructionsAt(layout, sid); err != nil {
		t.Fatalf("RemoveSessionStandingInstructionsAt over symlink: %v", err)
	}
	if _, err := os.Lstat(sidecar); !os.IsNotExist(err) {
		t.Fatalf("symlink sidecar still exists after remove: %v", err)
	}
	gotSentinel, err = os.ReadFile(sentinel)
	if err != nil {
		t.Fatalf("read sentinel after remove: %v", err)
	}
	if string(gotSentinel) != "untouched" {
		t.Fatalf("remove modified sentinel: got %q", string(gotSentinel))
	}
}

// TestStandingCheckR2ClassifyOrphanedInstructionsReloadHold verifies D2-R2:
// an orphaned `instructions-reload-*` hold (which has no MoveOperation row in
// SQLite) that already reached HarnessRestarted/Started must be classified for
// release on reconnect, not kept unsettled forever.
func TestStandingCheckR2ClassifyOrphanedInstructionsReloadHold(t *testing.T) {
	hold := &InPlaceMoveHold{
		OperationID:      "instructions-reload-test",
		HarnessRestarted: true,
		ReloadPhase:      &InPlaceReloadPhase{Phase: InPlaceReloadPhaseStarted},
	}
	action := ClassifyOrphanedInPlaceMoveHold(hold, nil)
	if action.Kind != OrphanedInPlaceMoveHoldRelease {
		t.Fatalf("ClassifyOrphanedInPlaceMoveHold(instructions-reload-*, nil) = %v, want OrphanedInPlaceMoveHoldRelease (%v)",
			action.Kind, OrphanedInPlaceMoveHoldRelease)
	}
}
