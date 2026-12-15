package controller

import (
	"slices"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestContainerPushURLsAfterGithubHTTPSRewrite(t *testing.T) {
	fetch := "https://github.com/EnigmaCurry/ratchet.git"
	bundle := core.ProjectBundleSpec{
		Primary: "ratchet",
		Repositories: []core.RepositorySpec{{
			Destination: "ratchet",
			URL:         &fetch,
			PushURLs: []string{
				"git@github.com:EnigmaCurry/ratchet.git",
				"git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git",
				"ssh://git@example.com/EnigmaCurry/ratchet.git",
				"https://mirror.example.com/EnigmaCurry/ratchet.git",
			},
		}},
	}

	// Mirrors controller_provisioning.go: rewrite standard github.com SSH URLs
	// to HTTPS first, then drop remaining unrewritten SSH push URLs for containers.
	useGithubHTTPSURLs(&bundle)
	bundle = core.FilterContainerBundlePushURLs(&bundle)

	want := []string{
		"https://github.com/EnigmaCurry/ratchet.git",
		"https://mirror.example.com/EnigmaCurry/ratchet.git",
	}
	if !slices.Equal(bundle.Repositories[0].PushURLs, want) {
		t.Fatalf("PushURLs = %q, want %q", bundle.Repositories[0].PushURLs, want)
	}
}
