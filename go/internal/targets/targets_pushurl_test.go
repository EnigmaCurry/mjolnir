package targets

import (
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func planHasPushURL(plan core.CommandPlan, pushURL string) bool {
	want := "remote.origin.pushurl=" + pushURL
	for _, cmd := range plan.Commands {
		for _, arg := range cmd.Args {
			if strings.Contains(arg, want) {
				return true
			}
		}
	}
	return false
}

func planHasAnyPushURL(plan core.CommandPlan) bool {
	for _, cmd := range plan.Commands {
		for _, arg := range cmd.Args {
			if strings.Contains(arg, "remote.origin.pushurl=") {
				return true
			}
		}
	}
	return false
}

func TestProvisionPlanDropsSSHPushURLsForHTTPSContainersOnly(t *testing.T) {
	httpsFetch := "https://github.com/EnigmaCurry/ratchet.git"
	sshFetch := "git@github.com:EnigmaCurry/ratchet.git"
	sshDeployPush := "git@deploy--github.com--enigmacurry-ratchet:EnigmaCurry/ratchet.git"
	sshSchemePush := "ssh://git@example.com/EnigmaCurry/ratchet.git"
	httpsUserPush := "https://mirror.example.com/EnigmaCurry/ratchet.git"

	mixedBundle := core.ProjectBundleSpec{
		Primary: "ratchet",
		Repositories: []core.RepositorySpec{{
			Destination: "ratchet",
			URL:         &httpsFetch,
			PushURLs:    []string{sshDeployPush, sshSchemePush, httpsUserPush},
		}},
	}
	sshOnlyBundle := core.ProjectBundleSpec{
		Primary: "ratchet",
		Repositories: []core.RepositorySpec{{
			Destination: "ratchet",
			URL:         &httpsFetch,
			PushURLs:    []string{sshDeployPush},
		}},
	}
	sshFetchBundle := core.ProjectBundleSpec{
		Primary: "ratchet",
		Repositories: []core.RepositorySpec{{
			Destination: "ratchet",
			URL:         &sshFetch,
			PushURLs:    []string{sshDeployPush},
		}},
	}

	containerTemplate := &core.TargetsContainerTemplate{Image: "ghcr.io/example/dev:latest"}
	sshTarget := &core.SshTarget{Destination: "ryan@builder.example.test", Os: core.SshHostOsPosix}

	containerTemplates := []struct {
		name     string
		template core.TargetsTargetTemplate
	}{
		{"local-podman", core.TargetsTargetTemplate{Kind: core.TargetsTargetTemplateLocalPodman, Container: containerTemplate}},
		{"local-docker", core.TargetsTargetTemplate{Kind: core.TargetsTargetTemplateLocalDocker, Container: containerTemplate}},
		{"ssh-podman", core.TargetsTargetTemplate{Kind: core.TargetsTargetTemplateSshPodman, SSH: sshTarget, Container: containerTemplate}},
		{"ssh-nitro", core.TargetsTargetTemplate{Kind: core.TargetsTargetTemplateSshNitro, SSH: sshTarget, Container: containerTemplate}},
	}

	for _, tc := range containerTemplates {
		t.Run(tc.name+"_drops_ssh_keeps_https", func(t *testing.T) {
			plan, err := ProvisionPlan(&tc.template, "sess-pushurl-1", "test-instance", &mixedBundle, nil, nil)
			if err != nil {
				t.Fatalf("ProvisionPlan(%s): %v", tc.name, err)
			}
			if planHasPushURL(plan, sshDeployPush) || planHasPushURL(plan, sshSchemePush) {
				t.Fatalf("%s container plan carried SSH pushurl: %+v", tc.name, plan.Commands)
			}
			if !planHasPushURL(plan, httpsUserPush) {
				t.Fatalf("%s container plan dropped explicit HTTPS pushurl", tc.name)
			}
		})

		t.Run(tc.name+"_ssh_only_falls_back_to_fetch", func(t *testing.T) {
			plan, err := ProvisionPlan(&tc.template, "sess-pushurl-2", "test-instance", &sshOnlyBundle, nil, nil)
			if err != nil {
				t.Fatalf("ProvisionPlan(%s): %v", tc.name, err)
			}
			if planHasAnyPushURL(plan) {
				t.Fatalf("%s container plan should omit remote.origin.pushurl when all pushurls are SSH: %+v", tc.name, plan.Commands)
			}
		})

		t.Run(tc.name+"_ssh_fetch_keeps_ssh_pushurl", func(t *testing.T) {
			plan, err := ProvisionPlan(&tc.template, "sess-pushurl-3", "test-instance", &sshFetchBundle, nil, nil)
			if err != nil {
				t.Fatalf("ProvisionPlan(%s): %v", tc.name, err)
			}
			if !planHasPushURL(plan, sshDeployPush) {
				t.Fatalf("%s container plan with SSH fetch dropped SSH pushurl", tc.name)
			}
		})
	}

	// Non-container targets (ssh-bare and local bundle) keep SSH pushurls unchanged.
	t.Run("ssh-bare_keeps_ssh_pushurl", func(t *testing.T) {
		bareTemplate := core.TargetsTargetTemplate{Kind: core.TargetsTargetTemplateSshBare, SSH: sshTarget, WorkspacePrefix: "/srv/mjolnir"}
		plan, err := ProvisionPlan(&bareTemplate, "sess-pushurl-bare", "test-instance", &mixedBundle, nil, nil)
		if err != nil {
			t.Fatalf("ProvisionPlan(ssh-bare): %v", err)
		}
		if !planHasPushURL(plan, sshDeployPush) || !planHasPushURL(plan, httpsUserPush) {
			t.Fatalf("ssh-bare plan must keep both SSH and HTTPS pushurls")
		}
	})

	t.Run("local_bundle_keeps_ssh_pushurl", func(t *testing.T) {
		plan, err := ProvisionLocalBundlePlan(&mixedBundle, "/tmp/worker-root", CloneCredentials{})
		if err != nil {
			t.Fatalf("ProvisionLocalBundlePlan: %v", err)
		}
		if !planHasPushURL(plan, sshDeployPush) || !planHasPushURL(plan, httpsUserPush) {
			t.Fatalf("ProvisionLocalBundlePlan must keep both SSH and HTTPS pushurls")
		}
	})

	// RecoverCheckoutPlan drops SSH pushurls for container locators and keeps them for bare locators.
	t.Run("recover_checkout_container_drops_ssh_pushurl", func(t *testing.T) {
		locator := core.TargetsTargetLocator{
			Kind:        core.TargetsTargetLocatorLocalPodman,
			ContainerID: mustResourceName(t, "sess-pushurl-rec"),
		}
		plan, err := RecoverCheckoutPlan(&locator, "sess-pushurl-rec", &mixedBundle, "/workspace", CloneCredentials{}, map[string]struct{}{})
		if err != nil {
			t.Fatalf("RecoverCheckoutPlan(container): %v", err)
		}
		if planHasPushURL(plan, sshDeployPush) || planHasPushURL(plan, sshSchemePush) {
			t.Fatalf("container RecoverCheckoutPlan carried SSH pushurl")
		}
		if !planHasPushURL(plan, httpsUserPush) {
			t.Fatalf("container RecoverCheckoutPlan dropped HTTPS pushurl")
		}
	})

	t.Run("recover_checkout_ssh_bare_keeps_ssh_pushurl", func(t *testing.T) {
		locator := core.TargetsTargetLocator{
			Kind:      core.TargetsTargetLocatorSshBare,
			SSH:       sshTarget,
			Workspace: "/home/ryan/.local/share/mjolnir/workspaces/sess-pushurl-rec",
		}
		plan, err := RecoverCheckoutPlan(&locator, "sess-pushurl-rec", &mixedBundle, locator.Workspace, CloneCredentials{}, map[string]struct{}{})
		if err != nil {
			t.Fatalf("RecoverCheckoutPlan(ssh-bare): %v", err)
		}
		if !planHasPushURL(plan, sshDeployPush) {
			t.Fatalf("ssh-bare RecoverCheckoutPlan dropped SSH pushurl")
		}
	})
}
