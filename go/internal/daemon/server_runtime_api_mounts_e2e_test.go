// Fork E2E HTTP daemon test for per-session additional mounts (#190):
// exercises the full HTTP server -> ApiBackend -> RuntimeState -> Controller
// stack for POST /api/v1/sessions with additional_mounts, target refusals,
// auth enforcement, persistence in SQLite + row projection, and immediate
// subsequent lifecycle admission (foreground gate, container-upgrade admission,
// set-container-settings, and HTTP destroy).

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/server"
	"github.com/BrokkAi/mjolnir/go/internal/store"
)

func TestStartSessionMountsE2EHTTPAndLifecycleAdmission(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !startupPromptTestStore(t) {
		return
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	// Ensure provisioning never invokes a real host podman binary; fail fast
	// so the background provision lifecycle settles cleanly in milliseconds.
	fakeBin := t.TempDir()
	core.InstallFakeCommand(fakeBin, "podman", "#!/bin/sh\necho 'test fake podman disabled' >&2\nexit 1\n")
	t.Setenv("PATH", fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"))

	cfg := runtimeTestConfig()
	repoDir := filepath.Join(t.TempDir(), "project")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repoDir: %v", err)
	}
	store.TestGit(repoDir, []string{"init", "-q"})
	store.TestGit(repoDir, []string{"remote", "add", "origin", "https://github.com/example/project.git"})
	bundle := cfg.Bundles["project"]
	bundle.Repositories[0].Local = &repoDir
	bundle.Repositories[0].Destination = "main"
	cfg.Bundles["project"] = bundle
	cfg.Targets["podman"] = core.TargetTemplateLocalPodman{
		ContainerTemplate: core.ContainerTemplate{
			Image:      "unused-test-image:latest",
			PullPolicy: core.ImagePullPolicyNever,
		},
	}
	cfg.Targets["nitro"] = core.TargetTemplateSshNitro{
		SSH: core.SshConnection{
			Host:      "nitro.example.test",
			ExtraArgs: []string{},
		},
		ContainerTemplate: core.ContainerTemplate{
			Image:      "unused-test-image:latest",
			PullPolicy: core.ImagePullPolicyNever,
		},
	}
	if err := cfg.Save(); err != nil {
		t.Fatalf("save config: %v", err)
	}

	state := testRuntimeStateLoadingTheStore(t)
	if err := state.ReloadController(ctx); err != nil {
		t.Fatalf("reload controller: %v", err)
	}
	baseURL, _ := startLiveDaemonHTTPServer(t, state)

	// Create a workspace via HTTP so POST /api/v1/sessions can place new sessions.
	wsStatus, wsBody := doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/workspaces", map[string]any{"name": "bridge"})
	if wsStatus != http.StatusCreated && wsStatus != http.StatusOK {
		t.Fatalf("POST /workspaces status = %d, want 201/200 (body=%s)", wsStatus, wsBody)
	}

	// 1. Unauthenticated POST /api/v1/sessions with additional_mounts -> 401.
	unauthReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/v1/sessions",
		bytes.NewBufferString(`{"profile_id":"codex","target_id":"podman","bundle_id":"project","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","read_only":true}]}`))
	if err != nil {
		t.Fatalf("new unauth request: %v", err)
	}
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthResp, err := (&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}).Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth POST /sessions: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST /sessions status = %d, want 401", unauthResp.StatusCode)
	}

	// 2. Non-container / bare targets refuse additional_mounts with 400 and create no session.
	for _, tc := range []struct {
		name string
		body map[string]any
		want string
	}{
		{
			name: "local-bare",
			body: map[string]any{
				"profile_id":        "codex",
				"target_id":         "local",
				"project_directory": filepath.Join(t.TempDir(), "proj"),
				"additional_mounts": []core.AdditionalMount{{Source: "/srv/a", Destination: "/mnt/a", Access: core.MountAccessRo}},
			},
			want: "bare targets",
		},
		{
			name: "ssh-nitro",
			body: map[string]any{
				"profile_id":        "codex",
				"target_id":         "nitro",
				"bundle_id":         "project",
				"additional_mounts": []core.AdditionalMount{{Source: "/srv/a", Destination: "/mnt/a", Access: core.MountAccessRo}},
			},
			want: "non-container targets",
		},
	} {
		t.Run("refuse_"+tc.name, func(t *testing.T) {
			status, body := doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/sessions", tc.body)
			if status != http.StatusBadRequest {
				t.Fatalf("POST /sessions (%s) status = %d, want 400 (body=%s)", tc.name, status, body)
			}
			if !strings.Contains(strings.ToLower(string(body)), tc.want) {
				t.Fatalf("POST /sessions (%s) body = %s, want %q", tc.name, body, tc.want)
			}
		})
	}

	// 3. Valid POST /api/v1/sessions with repeatable ro + rw mounts (including
	// same source mounted at two destinations) -> 201 and persisted in SQLite.
	mountSrc := t.TempDir()
	sharedSrc := t.TempDir()
	wantMounts := []core.AdditionalMount{
		{Source: mountSrc, Destination: "/root/.config/forgejo", Access: core.MountAccessRo},
		{Source: mountSrc, Destination: "/home/hel/.config/forgejo", Access: core.MountAccessRo},
		{Source: sharedSrc, Destination: "/workspace/shared", Access: core.MountAccessRw},
	}
	profileID := "codex"
	targetID := "podman"
	bundleID := "project"
	status, body := doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/sessions", server.StartSessionRequest{
		ProfileID:        &profileID,
		TargetID:         &targetID,
		BundleID:         &bundleID,
		AdditionalMounts: wantMounts,
	})
	if status != http.StatusCreated {
		t.Fatalf("POST /sessions with mounts status = %d, want 201 (body=%s)", status, body)
	}
	var started server.StartSessionResponse
	if err := json.Unmarshal(body, &started); err != nil {
		t.Fatalf("decode POST /sessions response: %v (%s)", err, body)
	}
	sessionID := started.SessionID
	if sessionID == "" {
		t.Fatalf("POST /sessions returned empty session id (%s)", body)
	}

	// Verify persisted mounts in SQLite.
	record, err := store.LoadSessionRecord(sessionID)
	if err != nil {
		t.Fatalf("LoadSessionRecord(%s): %v", sessionID, err)
	}
	if record == nil {
		t.Fatalf("session %s missing from store after HTTP 201", sessionID)
	}
	if !reflect.DeepEqual(record.AdditionalMounts, wantMounts) {
		t.Fatalf("persisted AdditionalMounts = %#v, want %#v", record.AdditionalMounts, wantMounts)
	}

	// Wait for the background provisioning attempt (which fails fast against fake podman)
	// to finish so no lifecycle is active for this session.
	deadline := time.Now().Add(10 * time.Second)
	for {
		active := false
		for _, op := range state.ActiveLifecycles() {
			if op.SessionID == sessionID {
				active = true
				break
			}
		}
		if !active {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("initial provision lifecycle for %s did not settle within 10s", sessionID)
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Verify GET /api/v1/sessions/{id}/row exposes the persisted mounts.
	status, rowBody := doDaemonHTTP(t, ctx, http.MethodGet, baseURL+"/api/v1/sessions/"+sessionID+"/row", nil)
	if status != http.StatusOK {
		t.Fatalf("GET /sessions/%s/row status = %d (body=%s)", sessionID, status, rowBody)
	}
	var rowEnvelope struct {
		Row struct {
			AdditionalMounts []core.AdditionalMount `json:"additional_mounts"`
		} `json:"row"`
	}
	if err := json.Unmarshal(rowBody, &rowEnvelope); err != nil {
		t.Fatalf("decode row: %v (%s)", err, rowBody)
	}
	if !reflect.DeepEqual(rowEnvelope.Row.AdditionalMounts, wantMounts) {
		t.Fatalf("row AdditionalMounts = %#v, want %#v", rowEnvelope.Row.AdditionalMounts, wantMounts)
	}

	// Verify POST /api/v1/actions set-container-settings also works immediately
	// after creation and leaves no gate/admission held.
	updatedMounts := []core.AdditionalMount{
		{Source: mountSrc, Destination: "/root/.config/forgejo", Access: core.MountAccessRo},
	}
	status, setBody := doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/actions", map[string]any{
		"action":     "set-container-settings",
		"session_id": sessionID,
		"mounts":     updatedMounts,
	})
	if status != http.StatusOK && status != http.StatusAccepted {
		t.Fatalf("POST /actions set-container-settings status = %d (body=%s)", status, setBody)
	}
	updatedRecord, err := store.LoadSessionRecord(sessionID)
	if err != nil {
		t.Fatalf("LoadSessionRecord after set-container-settings: %v", err)
	}
	if !reflect.DeepEqual(updatedRecord.AdditionalMounts, updatedMounts) {
		t.Fatalf("updated AdditionalMounts = %#v, want %#v", updatedRecord.AdditionalMounts, updatedMounts)
	}

	// 4. Mandatory post-operation lifecycle admission checks:
	// (a) TryEnterForeground succeeds immediately (no leaked gate/admission).
	assertSessionGateFree(t, state, sessionID, "after POST /sessions with additional_mounts")

	// (b) container-upgrade lifecycle admission enters foreground immediately and releases cleanly.
	assertUpgradeLifecycleAdmitted(t, ctx, state, sessionID)
	assertSessionGateFree(t, state, sessionID, "after container-upgrade admission")

	// (c) restart lifecycle admission enters foreground immediately and releases cleanly.
	restartEntered := make(chan struct{})
	restartRes, err := state.startOrJoinLifecycle(ctx, sessionID, lifecycleKindRestart,
		func(_ context.Context, _ *RuntimeState, _ string, _ LifecycleControl, _ core.SessionAdmission) (daemonLifecycleResult, error) {
			close(restartEntered)
			return daemonLifecycleResultDone{}, nil
		})
	if err != nil {
		t.Fatalf("start restart lifecycle on %s: %v", sessionID, err)
	}
	select {
	case <-restartEntered:
	case <-ctx.Done():
		t.Fatalf("restart lifecycle on %s did not enter foreground", sessionID)
	}
	if _, err := runtimeStateWaitLifecycleResult(ctx, restartRes); err != nil {
		t.Fatalf("wait restart lifecycle on %s: %v", sessionID, err)
	}
	assertSessionGateFree(t, state, sessionID, "after restart admission")

	// (d) HTTP POST /api/v1/sessions/{id}/destroy is admitted immediately and removes the session.
	status, destroyBody := doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/sessions/"+sessionID+"/destroy", map[string]any{})
	if status != http.StatusAccepted && status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("POST /sessions/%s/destroy status = %d (body=%s)", sessionID, status, destroyBody)
	}
	waitForSessionGoneOverHTTP(t, ctx, state, baseURL, sessionID, 5*time.Second)
}
