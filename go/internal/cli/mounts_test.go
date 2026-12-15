package cli

import (
	"reflect"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestParseNewMountCLIFlags(t *testing.T) {
	parsed, err := parseCommandLine([]string{
		"new",
		"--bundle", "app",
		"--mount", "/srv/forgejo:/root/.config/forgejo",
		"--mount", "/srv/forgejo:/home/hel/.config/forgejo:ro",
		"--mount", "/srv/shared:/workspace/shared:rw",
	})
	if err != nil {
		t.Fatalf("parse mj new --mount: %v", err)
	}
	newCmd, ok := parsed.command.(commandNew)
	if !ok {
		t.Fatalf("command = %T, want commandNew", parsed.command)
	}
	wantSpecs := []string{
		"/srv/forgejo:/root/.config/forgejo",
		"/srv/forgejo:/home/hel/.config/forgejo:ro",
		"/srv/shared:/workspace/shared:rw",
	}
	if !reflect.DeepEqual(newCmd.args.mounts, wantSpecs) {
		t.Fatalf("mounts = %#v, want %#v", newCmd.args.mounts, wantSpecs)
	}

	got, err := parseNewSessionMounts(newCmd.args.mounts)
	if err != nil {
		t.Fatalf("parseNewSessionMounts: %v", err)
	}
	want := []core.AdditionalMount{
		{Source: "/srv/forgejo", Destination: "/root/.config/forgejo", Access: core.MountAccessRo},
		{Source: "/srv/forgejo", Destination: "/home/hel/.config/forgejo", Access: core.MountAccessRo},
		{Source: "/srv/shared", Destination: "/workspace/shared", Access: core.MountAccessRw},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parsed mounts = %#v, want %#v", got, want)
	}
}

func TestParseNewSessionMountsValidation(t *testing.T) {
	if got, err := parseNewSessionMounts(nil); err != nil || got != nil {
		t.Fatalf("empty specs = (%#v, %v), want (nil, nil)", got, err)
	}

	cases := []struct {
		name      string
		specs     []string
		wantError string
	}{
		{
			name:      "missing destination",
			specs:     []string{"/srv/data"},
			wantError: "expected SRC:DST[:ro|rw]",
		},
		{
			name:      "too many colons",
			specs:     []string{"/srv/data:/mnt/data:ro:extra"},
			wantError: "expected SRC:DST[:ro|rw]",
		},
		{
			name:      "empty source",
			specs:     []string{":/mnt/data"},
			wantError: "must not be empty",
		},
		{
			name:      "empty destination",
			specs:     []string{"/srv/data:"},
			wantError: "must not be empty",
		},
		{
			name:      "invalid mode cow",
			specs:     []string{"/srv/data:/mnt/data:cow"},
			wantError: "must be ro or rw",
		},
		{
			name:      "invalid mode rwx",
			specs:     []string{"/srv/data:/mnt/data:rwx"},
			wantError: "must be ro or rw",
		},
		{
			name:      "relative source",
			specs:     []string{"relative/src:/mnt/data"},
			wantError: "absolute",
		},
		{
			name:      "relative destination",
			specs:     []string{"/srv/data:relative/dst"},
			wantError: "absolute",
		},
		{
			name:      "parent traversal",
			specs:     []string{"/srv/../etc:/mnt/data"},
			wantError: "..",
		},
		{
			name:      "comma in path",
			specs:     []string{"/srv/a,b:/mnt/data"},
			wantError: "','",
		},
		{
			name:      "duplicate destination",
			specs:     []string{"/srv/a:/mnt/data:ro", "/srv/b:/mnt/data:rw"},
			wantError: "more than once",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseNewSessionMounts(tc.specs)
			if err == nil {
				t.Fatalf("expected error for %v, got %#v", tc.specs, got)
			}
			if !strings.Contains(strings.ToLower(err.Error()), strings.ToLower(tc.wantError)) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantError)
			}
		})
	}
}
