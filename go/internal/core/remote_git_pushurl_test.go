package core

import (
	"slices"
	"testing"
)

func TestIsSSHGitRemoteURL(t *testing.T) {
	cases := []struct {
		url  string
		want bool
	}{
		// Explicit SSH schemes
		{"ssh://git@github.com/EnigmaCurry/ratchet.git", true},
		{"SSH://deploy-alias/org/repo.git", true},
		{"ssh://git@example.com:2222/team/repo.git", true},
		{"git+ssh://git@example.com/team/repo.git", true},
		{"ssh+git://git@example.com/team/repo.git", true},
		// SCP-like SSH remotes
		{"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git", true},
		{"git@github.com:EnigmaCurry/ratchet.git", true},
		{"deploy-alias:org/repo.git", true},
		{"git@[2001:db8::1]:org/repo.git", true},
		{"  git@github.com:org/repo.git  ", true},
		// Non-SSH remotes (kept)
		{"https://github.com/EnigmaCurry/ratchet.git", false},
		{"HTTPS://push.example.com:8443/org/repo.git", false},
		{"http://forge.internal:3000/org/repo.git", false},
		{"git://example.com/org/repo.git", false},
		{"file:///srv/git/repo.git", false},
		{"/srv/git/repo:with:colon.git", false},
		{"./relative:path/repo.git", false},
		{"C:/Users/dev/repo", false},
		{`C:\Users\dev\repo`, false},
		// Git remote-helper transports (`<helper>::<address>`) are never SSH
		{"gcrypt::/srv/git/repo.git", false},
		{"hg::/srv/hg/repo", false},
		{"ext::echo hi", false},
		{"fd::0", false},
		{"gcrypt::git@github.com:org/repo.git", false},
		{"gcrypt::ssh://git@example.com/org/repo.git", false},
		// Malformed / non-host strings
		{"git@:org/repo.git", false},
		{"not a host:org/repo.git", false},
		{"", false},
		{"   ", false},
		{"host:", false},
		{":path", false},
	}
	for _, tc := range cases {
		if got := IsSSHGitRemoteURL(tc.url); got != tc.want {
			t.Errorf("IsSSHGitRemoteURL(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

func TestFilterContainerPushURLs(t *testing.T) {
	cases := []struct {
		name     string
		fetchURL string
		pushURLs []string
		want     []string
	}{
		{
			name:     "https fetch drops single deploy-key ssh pushurl",
			fetchURL: "https://github.com/EnigmaCurry/ratchet.git",
			pushURLs: []string{"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git"},
			want:     nil,
		},
		{
			name:     "https fetch keeps https and remote-helper pushurls and drops ssh variants",
			fetchURL: "HTTPS://github.com/EnigmaCurry/ratchet.git",
			pushURLs: []string{
				"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git",
				"https://mirror.example.com/EnigmaCurry/ratchet.git",
				"gcrypt::/srv/git/repo.git",
				"hg::/srv/hg/repo",
				"ssh://git@github.com/EnigmaCurry/ratchet.git",
				"git+ssh://git@example.com/repo.git",
				"ssh+git://git@example.com/repo.git",
				"deploy-alias:EnigmaCurry/ratchet.git",
			},
			want: []string{
				"https://mirror.example.com/EnigmaCurry/ratchet.git",
				"gcrypt::/srv/git/repo.git",
				"hg::/srv/hg/repo",
			},
		},
		{
			name:     "ssh fetch preserves ssh pushurls",
			fetchURL: "git@github.com:EnigmaCurry/ratchet.git",
			pushURLs: []string{"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git"},
			want:     []string{"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git"},
		},
		{
			name:     "http fetch preserves pushurls unchanged",
			fetchURL: "http://forge.internal:3000/org/repo.git",
			pushURLs: []string{"git@forge.internal:org/repo.git"},
			want:     []string{"git@forge.internal:org/repo.git"},
		},
		{
			name:     "empty pushurls returns nil",
			fetchURL: "https://github.com/EnigmaCurry/ratchet.git",
			pushURLs: nil,
			want:     nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := FilterContainerPushURLs(tc.fetchURL, tc.pushURLs)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("FilterContainerPushURLs(%q, %q) = %q, want %q", tc.fetchURL, tc.pushURLs, got, tc.want)
			}
		})
	}
}

func TestFilterContainerBundlePushURLsDoesNotMutateInput(t *testing.T) {
	fetch := "https://github.com/EnigmaCurry/ratchet.git"
	origPush := []string{
		"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git",
		"https://push.example.com/ratchet.git",
	}
	bundle := ProjectBundleSpec{
		Primary: "ratchet",
		Repositories: []RepositorySpec{
			{
				Destination: "ratchet",
				URL:         &fetch,
				PushURLs:    slices.Clone(origPush),
			},
		},
	}

	filtered := FilterContainerBundlePushURLs(&bundle)
	if !slices.Equal(filtered.Repositories[0].PushURLs, []string{"https://push.example.com/ratchet.git"}) {
		t.Fatalf("filtered PushURLs = %q", filtered.Repositories[0].PushURLs)
	}
	if !slices.Equal(bundle.Repositories[0].PushURLs, origPush) {
		t.Fatalf("input bundle was mutated: %q", bundle.Repositories[0].PushURLs)
	}
}
