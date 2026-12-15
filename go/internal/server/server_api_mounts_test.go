package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestStartSessionForwardsAdditionalMounts(t *testing.T) {
	app, srv := apiApp(t, &FakeBackend{}, nil)

	want := []core.AdditionalMount{
		{Source: "/srv/forgejo", Destination: "/root/.config/forgejo", Access: core.MountAccessRo},
		{Source: "/srv/forgejo", Destination: "/home/hel/.config/forgejo", Access: core.MountAccessRo},
		{Source: "/srv/shared", Destination: "/workspace/shared", Access: core.MountAccessRw},
	}
	body, err := json.Marshal(StartSessionRequest{
		ProfileID:        strPtr("codex-1"),
		TargetID:         strPtr("podman"),
		BundleID:         strPtr("hel"),
		AdditionalMounts: want,
	})
	if err != nil {
		t.Fatal(err)
	}

	pending, req := startSessionAwaitingAction(t, app, srv, string(body))
	action := requireNewAction(t, req)
	if !reflect.DeepEqual(action.AdditionalMounts, want) {
		t.Fatalf("ControllerActionNew.AdditionalMounts = %#v, want %#v", action.AdditionalMounts, want)
	}
	req.Reply.Send(acceptedSession("session-mounts-1"))
	resp := pending.Await(t)
	if resp.Code != http.StatusCreated {
		t.Fatalf("status = %d, body = %s", resp.Code, resp.Body.String())
	}
}

func TestStartSessionAdditionalMountsUsesSameAuthRuleAsActions(t *testing.T) {
	srv := apiOptionsWithClientState(t, &FakeBackend{}, nil, absentPreferencesPath(t), nil)
	srv.options.SetLoopbackToken("loopback-mounts-token")
	app := serve(srv.options)

	body := `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","read_only":true}]}`

	// Unauthenticated is rejected with 401.
	resp := request(app, http.MethodPost, "/api/v1/sessions", map[string]string{"Content-Type": "application/json"}, body)
	if resp.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d, want 401 (%s)", resp.Code, resp.Body.String())
	}

	// Wrong bearer token is rejected with 401.
	resp = request(app, http.MethodPost, "/api/v1/sessions", map[string]string{
		"Content-Type":  "application/json",
		"Authorization": "Bearer wrong-token",
	}, body)
	if resp.Code != http.StatusUnauthorized {
		t.Fatalf("wrong bearer status = %d, want 401 (%s)", resp.Code, resp.Body.String())
	}

	// Loopback token is accepted (same requireAPIAuth rule as POST /api/v1/actions).
	pending := spawnRequest(func() *http.Response {
		rec := request(app, http.MethodPost, "/api/v1/sessions", map[string]string{
			"Content-Type":  "application/json",
			"Authorization": "Bearer loopback-mounts-token",
		}, body)
		return rec.Result()
	})
	forwarded, ok := srv.actions.Recv(t.Context())
	if !ok {
		t.Fatal("expected forwarded New action for loopback auth")
	}
	action := requireNewAction(t, forwarded)
	if len(action.AdditionalMounts) != 1 || action.AdditionalMounts[0].Destination != "/mnt/data" {
		t.Fatalf("forwarded mounts = %#v", action.AdditionalMounts)
	}
	forwarded.Reply.Send(acceptedSession("session-loopback-mount"))
	httpResp := pending.Await(t)
	defer httpResp.Body.Close()
	if httpResp.StatusCode != http.StatusCreated {
		t.Fatalf("loopback auth status = %d, want 201", httpResp.StatusCode)
	}
}

func TestStartSessionRefusesAdditionalMountsOnNonContainerTargets(t *testing.T) {
	app, _ := apiApp(t, &FakeBackend{}, func(snapshot *ViewerSnapshot) {
		snapshot.Targets = append(snapshot.Targets,
			ViewerTarget{
				ID:                       "local-bare",
				Kind:                     "local-bare",
				RequiresProjectDirectory: true,
				ResourceAllocationKind:   core.ResourceAllocationKindFixed,
			},
			ViewerTarget{
				ID:                       "ssh-bare",
				Kind:                     "ssh-bare",
				RequiresProjectDirectory: true,
				ResourceAllocationKind:   core.ResourceAllocationKindFixed,
			},
			ViewerTarget{
				ID:                     "nitro",
				Kind:                   "ssh-nitro",
				ResourceAllocationKind: core.ResourceAllocationKindContainer,
			},
			ViewerTarget{
				ID:                     "ec2",
				Kind:                   "aws-ec2",
				ResourceAllocationKind: core.ResourceAllocationKindAwsEc2,
			},
		)
	})

	cases := []struct {
		name      string
		body      string
		wantError string
	}{
		{
			name:      "local-bare",
			body:      `{"profile_id":"codex-1","target_id":"local-bare","project_directory":"/tmp/proj","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","read_only":true}]}`,
			wantError: "bare targets",
		},
		{
			name:      "ssh-bare",
			body:      `{"profile_id":"codex-1","target_id":"ssh-bare","project_directory":"/tmp/proj","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","read_only":true}]}`,
			wantError: "bare targets",
		},
		{
			name:      "ssh-nitro",
			body:      `{"profile_id":"codex-1","target_id":"nitro","bundle_id":"hel","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","read_only":true}]}`,
			wantError: "non-container targets",
		},
		{
			name:      "aws-ec2",
			body:      `{"profile_id":"codex-1","target_id":"ec2","bundle_id":"hel","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","read_only":true}]}`,
			wantError: "non-container targets",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := startRequest(app, tc.body)
			if resp.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (body=%s)", resp.Code, resp.Body.String())
			}
			msg := startErrorMessage(t, resp)
			if !strings.Contains(strings.ToLower(msg), strings.ToLower(tc.wantError)) {
				t.Fatalf("error = %q, want substring %q", msg, tc.wantError)
			}
		})
	}
}

func TestStartSessionAdditionalMountsValidation(t *testing.T) {
	app, _ := apiApp(t, &FakeBackend{}, nil)

	tooMany := make([]core.AdditionalMount, 0, maxMoveMounts+1)
	for i := range maxMoveMounts + 1 {
		tooMany = append(tooMany, core.AdditionalMount{
			Source:      fmt.Sprintf("/srv/dir-%d", i),
			Destination: fmt.Sprintf("/mnt/dir-%d", i),
			Access:      core.MountAccessRo,
		})
	}
	tooManyBody, err := json.Marshal(StartSessionRequest{
		ProfileID:        strPtr("codex-1"),
		TargetID:         strPtr("podman"),
		BundleID:         strPtr("hel"),
		AdditionalMounts: tooMany,
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name       string
		body       string
		wantStatus int
		wantError  string
	}{
		{
			name:       "unknown access",
			body:       `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"/srv/data","destination":"/mnt/data","access":"bogus"}]}`,
			wantStatus: http.StatusUnprocessableEntity,
			wantError:  "unknown mount access",
		},
		{
			name:       "relative source",
			body:       `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"rel/data","destination":"/mnt/data","read_only":true}]}`,
			wantStatus: http.StatusBadRequest,
			wantError:  "absolute",
		},
		{
			name:       "relative destination",
			body:       `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"/srv/data","destination":"rel/data","read_only":true}]}`,
			wantStatus: http.StatusBadRequest,
			wantError:  "absolute",
		},
		{
			name:       "parent traversal",
			body:       `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"/srv/../etc","destination":"/mnt/data","read_only":true}]}`,
			wantStatus: http.StatusBadRequest,
			wantError:  "..",
		},
		{
			name:       "comma in path",
			body:       `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"/srv/a,b","destination":"/mnt/data","read_only":true}]}`,
			wantStatus: http.StatusBadRequest,
			wantError:  "','",
		},
		{
			name:       "duplicate destination",
			body:       `{"profile_id":"codex-1","target_id":"podman","bundle_id":"hel","additional_mounts":[{"source":"/srv/a","destination":"/mnt/data","read_only":true},{"source":"/srv/b","destination":"/mnt/data","read_only":false,"access":"rw"}]}`,
			wantStatus: http.StatusBadRequest,
			wantError:  "more than once",
		},
		{
			name:       "too many mounts",
			body:       string(tooManyBody),
			wantStatus: http.StatusBadRequest,
			wantError:  "at most 32",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := startRequest(app, tc.body)
			if resp.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body=%s)", resp.Code, tc.wantStatus, resp.Body.String())
			}
			msg := strings.ToLower(resp.Body.String())
			if !strings.Contains(msg, strings.ToLower(tc.wantError)) {
				t.Fatalf("body = %q, want substring %q", resp.Body.String(), tc.wantError)
			}
		})
	}
}

func strPtr(s string) *string { return &s }
