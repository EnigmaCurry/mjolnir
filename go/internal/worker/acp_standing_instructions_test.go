package worker

import (
	"context"
	"strings"
	"testing"

	"github.com/BrokkAi/acp-go/jsonvalue"
	"github.com/BrokkAi/acp-go/schema"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestStandingInstructionsACPDeliveryNewLoadResume(t *testing.T) {
	orders := "You change nothing by your own hand."
	ctx := context.Background()

	// Standard ACP systemPrompt append: claude, codex, dsh.
	for _, harness := range []core.HarnessKind{
		core.HarnessKindClaude,
		core.HarnessKindCodex,
		core.HarnessKindDsh,
	} {
		t.Run(string(harness), func(t *testing.T) {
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
			if !strings.Contains(text, core.StandingInstructionsHeading) || !strings.Contains(text, orders) {
				t.Fatalf("composed text missing standing instructions:\n%s", text)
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
			std, ok := prompt.(SystemPromptAppendStandard)
			if !ok {
				t.Fatalf("prompt type = %T, want SystemPromptAppendStandard", prompt)
			}
			if std.Value.Mode != schema.SystemPromptModeAppend {
				t.Fatalf("mode = %v, want append", std.Value.Mode)
			}
			newReq := newSessionRequest(spec, nil, false, prompt)
			loadReq := loadSessionRequest(spec, nil, schema.SessionId("native-1"), prompt)
			resumeReq := resumeSessionRequest(spec, nil, schema.SessionId("native-1"), prompt)
			for name, sp := range map[string]*schema.SystemPrompt{
				"new":    newReq.SystemPrompt,
				"load":   loadReq.SystemPrompt,
				"resume": resumeReq.SystemPrompt,
			} {
				if sp == nil || len(sp.Content) == 0 || sp.Content[0].Text == nil || !strings.Contains(sp.Content[0].Text.Text, orders) {
					t.Fatalf("%s request missing standing instructions: %+v", name, sp)
				}
			}
		})
	}

	// Antigravity _meta.antigravity.systemPrompt.append on new, load, and resume.
	t.Run("antigravity", func(t *testing.T) {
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
			t.Fatalf("compose: %v", err)
		}
		caps := &schema.AgentCapabilities{
			Meta: schema.Meta{
				{Key: "antigravity", Value: jsonvalue.Object{
					{Key: "systemPrompt", Value: jsonvalue.Object{
						{Key: "append", Value: true},
					}},
				}},
			},
		}
		prompt, err := deliver(ctx, spec, caps, nil, text, nil)
		if err != nil {
			t.Fatalf("deliver: %v", err)
		}
		agy, ok := prompt.(SystemPromptAppendAntigravity)
		if !ok {
			t.Fatalf("prompt type = %T, want SystemPromptAppendAntigravity", prompt)
		}
		if !strings.Contains(agy.Value, orders) {
			t.Fatalf("antigravity prompt missing orders:\n%s", agy.Value)
		}
		newReq := newSessionRequest(spec, nil, false, prompt)
		loadReq := loadSessionRequest(spec, nil, schema.SessionId("native-1"), prompt)
		resumeReq := resumeSessionRequest(spec, nil, schema.SessionId("native-1"), prompt)
		for name, meta := range map[string]schema.Meta{
			"new":    newReq.Meta,
			"load":   loadReq.Meta,
			"resume": resumeReq.Meta,
		} {
			got, _ := jsonPath(meta, "antigravity", "systemPrompt", "append").(string)
			if !strings.Contains(got, orders) {
				t.Fatalf("%s antigravity _meta missing standing instructions: %q", name, got)
			}
		}
	})

	// Staging-delivered harnesses (open-code) do not deliver over ACP.
	t.Run("open-code-uses-staging", func(t *testing.T) {
		spec := &LaunchSpec{
			Harness:              core.HarnessKindOpenCode,
			Cwd:                  "/workspace",
			StandingInstructions: &orders,
		}
		text, err := compose(ctx, spec, true, nil)
		if err != nil {
			t.Fatalf("compose: %v", err)
		}
		if text != "" {
			t.Fatalf("open-code ACP compose = %q, want empty (delivered by staging)", text)
		}
	})
}

func TestStandingInstructionsNeverLeakToSubagentsInWorker(t *testing.T) {
	orders := "Top-level officer orders."
	ctx := context.Background()
	workerRole := core.InstructionRoleWorker
	workerKind := core.SubagentKindWorker

	if got := topLevelStandingInstructions(&core.WorkerLaunchConfig{StandingInstructions: &orders}); got == nil || *got != orders {
		t.Fatalf("top-level launch lost instructions: %v", got)
	}
	for _, tc := range []struct {
		name   string
		launch core.WorkerLaunchConfig
	}{
		{"subagent-kind", core.WorkerLaunchConfig{SubagentKind: &workerKind, StandingInstructions: &orders}},
		{"handback-tool", core.WorkerLaunchConfig{HandbackTool: true, StandingInstructions: &orders}},
		{"orchestrator", core.WorkerLaunchConfig{Orchestrator: true, StandingInstructions: &orders}},
		{"reviewer", core.WorkerLaunchConfig{ReviewerLaunch: &core.ReviewerLaunchConfig{Role: core.ReviewChildRoleReviewer}, StandingInstructions: &orders}},
		{"managed-subagent-env", core.WorkerLaunchConfig{Environment: map[string]string{core.SessionManagedSubagentEnv: "1"}, StandingInstructions: &orders}},
		{"child-report-dir-env", core.WorkerLaunchConfig{Environment: map[string]string{core.ChildReportDirEnv: "/tmp/reports/child"}, StandingInstructions: &orders}},
	} {
		if got := topLevelStandingInstructions(&tc.launch); got != nil {
			t.Fatalf("%s leaked instructions in topLevelStandingInstructions: %q", tc.name, *got)
		}
	}

	taskName := "worker-slice"
	for _, tc := range []struct {
		name string
		spec *LaunchSpec
	}{
		{
			name: "worker-child",
			spec: &LaunchSpec{
				Harness:              core.HarnessKindAntigravity,
				ManagedSubagent:      true,
				InstructionRole:      &workerRole,
				StandingInstructions: &orders,
				SubagentMCPSocket: &SubagentMcpSocket{
					Path: "/tmp/child.sock",
					Role: core.SubagentMcpRoleChild,
				},
			},
		},
		{
			name: "parent-peer-only",
			spec: &LaunchSpec{
				Harness:              core.HarnessKindClaude,
				HasParentPeer:        true,
				StandingInstructions: &orders,
			},
		},
		{
			name: "task-name-only",
			spec: &LaunchSpec{
				Harness:              core.HarnessKindCodex,
				TaskName:             &taskName,
				StandingInstructions: &orders,
			},
		},
		{
			name: "discovery-probe",
			spec: &LaunchSpec{
				Harness:              core.HarnessKindClaude,
				Discovery:            true,
				StandingInstructions: &orders,
			},
		},
		{
			name: "managed-subagent-env-in-spec",
			spec: &LaunchSpec{
				Harness:              core.HarnessKindClaude,
				Environment:          map[string]string{core.SessionManagedSubagentEnv: "1"},
				StandingInstructions: &orders,
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			text, err := compose(ctx, tc.spec, true, nil)
			if err != nil {
				t.Fatalf("compose %s: %v", tc.name, err)
			}
			if strings.Contains(text, orders) || strings.Contains(text, core.StandingInstructionsHeading) {
				t.Fatalf("%s ACP compose leaked standing instructions:\n%s", tc.name, text)
			}
		})
	}
}
