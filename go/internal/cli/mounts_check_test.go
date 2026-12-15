package cli

import (
	"strings"
	"testing"
)

func TestParseNewSessionMountsCheckEdgeCases(t *testing.T) {
	// Same host source mounted at two distinct destinations is allowed.
	got, err := parseNewSessionMounts([]string{
		"/srv/cfg:/root/.config/forgejo",
		"/srv/cfg:/home/hel/.config/forgejo:ro",
	})
	if err != nil {
		t.Fatalf("same source at two destinations rejected: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("len(mounts) = %d, want 2", len(got))
	}

	rejected := []struct {
		name      string
		specs     []string
		wantError string
	}{
		{"windows_drive_backslash", []string{`C:\Users\dev:/mnt/dev`}, "must be ro or rw"},
		{"windows_drive_slash", []string{"C:/Users/dev:/mnt/dev"}, "must be ro or rw"},
		{"windows_drive_with_mode", []string{"C:/Users/dev:/mnt/dev:ro"}, "expected src:dst[:ro|rw]"},
		{"colon_in_source", []string{"/srv/a:b:/mnt/data"}, "must be ro or rw"},
		{"colon_in_destination", []string{"/srv/a:/mnt/b:c:ro"}, "expected src:dst[:ro|rw]"},
		{"tilde_source", []string{"~/cfg:/mnt/cfg"}, "absolute"},
		{"tilde_destination", []string{"/srv/cfg:~/cfg"}, "absolute"},
		{"trailing_ro_rw", []string{"/srv/a:/mnt/a:ro:rw"}, "expected src:dst[:ro|rw]"},
		{"empty_mode", []string{"/srv/a:/mnt/a:"}, "must be ro or rw"},
		{"exact_duplicate_pair", []string{"/srv/a:/mnt/a:ro", "/srv/a:/mnt/a:ro"}, "more than once"},
		{"empty_spec", []string{""}, "expected src:dst[:ro|rw]"},
	}
	for _, tc := range rejected {
		t.Run(tc.name, func(t *testing.T) {
			mounts, err := parseNewSessionMounts(tc.specs)
			if err == nil {
				t.Fatalf("expected error for %v, got %#v", tc.specs, mounts)
			}
			if !strings.Contains(strings.ToLower(err.Error()), tc.wantError) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantError)
			}
		})
	}
}
