package worker

import (
	"context"
	"strings"
	"testing"

	"github.com/BrokkAi/acp-go/jsonvalue"
	"github.com/BrokkAi/acp-go/schema"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestStandingCheckAllHarnessDeliveryOrderNoDoubleAppendAndClearIdentity(t *testing.T) {
	orders := "Standing order: delegate all file edits."
	ctx := context.Background()

	// ACP standard systemPrompt harnesses: claude, codex, dsh, muse.
	for _, harness := range []core.HarnessKind{
		core.HarnessKindClaude,
		core.HarnessKindCodex,
		core.HarnessKindDsh,
		core.HarnessKindMuse,
	} {
		t.Run("acp-"+string(harness), func(t *testing.T) {
			spec := &LaunchSpec{
				Harness:              harness,
				Cwd:                  "/workspace",
				AcceptedConfig:       NewShared(core.AcceptedSessionConfig{}),
				GoalRecovery:         NewShared(core.GoalRecoveryContext{}),
				StandingInstructions: &orders,
				SubagentMCPSocket: &SubagentMcpSocket{
					Path:                "/tmp/subagent.sock",
					Role:                core.SubagentMcpRoleParent,
					ProfileRegistration: true,
				},
			}
			text, err := compose(ctx, spec, true, nil)
			if err != nil {
				t.Fatalf("compose: %v", err)
			}
			if count := strings.Count(text, core.StandingInstructionsHeading); count != 1 {
				t.Fatalf("heading appeared %d times, want 1", count)
			}
			if count := strings.Count(text, orders); count != 1 {
				t.Fatalf("orders appeared %d times, want 1", count)
			}
			delegationIdx := strings.Index(text, core.DelegationRouting)
			ordersIdx := strings.Index(text, core.StandingInstructionsHeading)
			if delegationIdx < 0 || ordersIdx <= delegationIdx {
				t.Fatalf("orders must follow delegation routing (delegation=%d, orders=%d)", delegationIdx, ordersIdx)
			}
			caps := &schema.AgentCapabilities{
				SessionCapabilities: &schema.SessionCapabilities{
					SystemPrompt: &schema.SessionSystemPromptCapabilities{},
				},
			}
			prompt, err := deliver(ctx, spec, caps, nil, text, nil)
			if err != nil {
				t.Fatalf("deliver: %v", err)
			}
			for name, sp := range map[string]*schema.SystemPrompt{
				"new":    newSessionRequest(spec, nil, false, prompt).SystemPrompt,
				"load":   loadSessionRequest(spec, nil, schema.SessionId("n1"), prompt).SystemPrompt,
				"resume": resumeSessionRequest(spec, nil, schema.SessionId("n1"), prompt).SystemPrompt,
			} {
				if sp == nil || len(sp.Content) != 1 || sp.Content[0].Text == nil {
					t.Fatalf("%s unexpected SystemPrompt: %+v", name, sp)
				}
				if strings.Count(sp.Content[0].Text.Text, orders) != 1 {
					t.Fatalf("%s duplicated or lost orders: %q", name, sp.Content[0].Text.Text)
				}
			}

			// Cleared (nil vs "") restores exact byte-for-byte compose output.
			specNil := spec.Clone()
			specNil.StandingInstructions = nil
			empty := ""
			specEmpty := spec.Clone()
			specEmpty.StandingInstructions = &empty
			gotNil, err := compose(ctx, &specNil, true, nil)
			if err != nil {
				t.Fatal(err)
			}
			gotEmpty, err := compose(ctx, &specEmpty, true, nil)
			if err != nil {
				t.Fatal(err)
			}
			if gotNil != gotEmpty {
				t.Fatalf("nil vs empty compose mismatch")
			}
			if strings.Contains(gotNil, core.StandingInstructionsHeading) || strings.Contains(gotNil, orders) {
				t.Fatalf("cleared compose still contains standing instructions")
			}
		})
	}

	// Staging-delivered harnesses return empty from ACP compose.
	for _, harness := range []core.HarnessKind{
		core.HarnessKindOpenCode,
		core.HarnessKindKimi,
		core.HarnessKindGrok,
		core.HarnessKindMuseNative,
	} {
		t.Run("staging-"+string(harness), func(t *testing.T) {
			spec := &LaunchSpec{
				Harness:              harness,
				Cwd:                  "/workspace",
				StandingInstructions: &orders,
			}
			text, err := compose(ctx, spec, true, nil)
			if err != nil {
				t.Fatalf("compose: %v", err)
			}
			if text != "" {
				t.Fatalf("staging harness %s returned non-empty ACP compose: %q", harness, text)
			}
		})
	}

	// Mcode composes instructions for --append-system-prompt-file, and deliver returns nil.
	t.Run("mcode", func(t *testing.T) {
		spec := &LaunchSpec{
			Harness:              core.HarnessKindMcode,
			Cwd:                  "/workspace",
			StandingInstructions: &orders,
		}
		text, err := compose(ctx, spec, true, nil)
		if err != nil {
			t.Fatalf("compose: %v", err)
		}
		if strings.Count(text, orders) != 1 {
			t.Fatalf("mcode compose missing orders:\n%s", text)
		}
		prompt, err := deliver(ctx, spec, &schema.AgentCapabilities{}, nil, text, nil)
		if err != nil || prompt != nil {
			t.Fatalf("mcode deliver = (%v, %v), want (nil, nil)", prompt, err)
		}
	})

	// Antigravity: verify exact count 1 on new, load, resume.
	t.Run("antigravity-no-double-append", func(t *testing.T) {
		spec := &LaunchSpec{
			Harness:              core.HarnessKindAntigravity,
			Cwd:                  "/workspace",
			AcceptedConfig:       NewShared(core.AcceptedSessionConfig{}),
			StandingInstructions: &orders,
			SubagentMCPSocket: &SubagentMcpSocket{
				Path: "/tmp/subagent.sock",
				Role: core.SubagentMcpRoleParent,
			},
		}
		text, err := compose(ctx, spec, true, nil)
		if err != nil {
			t.Fatal(err)
		}
		caps := &schema.AgentCapabilities{
			Meta: schema.Meta{{Key: "antigravity", Value: jsonvalue.Object{
				{Key: "systemPrompt", Value: jsonvalue.Object{{Key: "append", Value: true}}},
			}}},
		}
		prompt, err := deliver(ctx, spec, caps, nil, text, nil)
		if err != nil {
			t.Fatal(err)
		}
		for name, meta := range map[string]schema.Meta{
			"new":    newSessionRequest(spec, nil, false, prompt).Meta,
			"load":   loadSessionRequest(spec, nil, schema.SessionId("n1"), prompt).Meta,
			"resume": resumeSessionRequest(spec, nil, schema.SessionId("n1"), prompt).Meta,
		} {
			got, _ := jsonPath(meta, "antigravity", "systemPrompt", "append").(string)
			if strings.Count(got, orders) != 1 || strings.Count(got, core.StandingInstructionsHeading) != 1 {
				t.Fatalf("%s antigravity _meta bad count: %q", name, got)
			}
		}
	})
}

// Reproduces Defect #1 (worker layer): topLevelStandingInstructions does not check
// config.IsManagedSubagent(), so a launch with MJOLNIR_MANAGED_SUBAGENT=1 retains
// StandingInstructions on LaunchSpec (relying solely on acp_instructions.go).
func TestStandingCheckTopLevelStandingInstructionsBlocksManagedSubagentEnv(t *testing.T) {
	orders := "Top-level officer orders."
	launch := core.WorkerLaunchConfig{
		Environment:          map[string]string{core.SessionManagedSubagentEnv: "1"},
		StandingInstructions: &orders,
	}
	if got := topLevelStandingInstructions(&launch); got != nil {
		t.Fatalf("DEFECT: topLevelStandingInstructions leaked instructions for IsManagedSubagent launch: %q", *got)
	}
}
