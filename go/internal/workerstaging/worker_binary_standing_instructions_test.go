package workerstaging

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
)

func TestAppendComposedSessionInstructionsOpenCodeStandingOrders(t *testing.T) {
	orders := "You change nothing by your own hand."
	stage := t.TempDir()
	policy := core.SubagentPolicy{Mode: core.SubagentPolicyMjolnir}
	if err := AppendSubagentPolicy(core.HarnessKindOpenCode, stage, &policy, 4, true); err != nil {
		t.Fatalf("AppendSubagentPolicy: %v", err)
	}
	launch := core.WorkerLaunchConfig{
		Harness:              core.HarnessKindOpenCode,
		Subagents:            policy,
		StandingInstructions: &orders,
	}
	if err := AppendComposedSessionInstructions(&launch, stage, "", false); err != nil {
		t.Fatalf("AppendComposedSessionInstructions: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(stage, "AGENTS.md"))
	if err != nil {
		t.Fatalf("read staged AGENTS.md: %v", err)
	}
	content := string(raw)
	delegationIdx := strings.Index(content, "# Delegation policy")
	ordersIdx := strings.Index(content, core.StandingInstructionsHeading)
	if delegationIdx < 0 {
		t.Fatalf("staged AGENTS.md missing delegation policy:\n%s", content)
	}
	if ordersIdx < 0 || !strings.Contains(content, orders) {
		t.Fatalf("staged AGENTS.md missing standing instructions:\n%s", content)
	}
	if ordersIdx <= delegationIdx {
		t.Fatalf("standing instructions must appear after delegation policy (delegation=%d, orders=%d)", delegationIdx, ordersIdx)
	}

	// Child launch must not leak standing instructions into staged AGENTS.md.
	childStage := t.TempDir()
	workerKind := core.SubagentKindWorker
	childLaunch := core.WorkerLaunchConfig{
		Harness:              core.HarnessKindOpenCode,
		SubagentKind:         &workerKind,
		HandbackTool:         true,
		StandingInstructions: &orders,
	}
	if err := AppendComposedSessionInstructions(&childLaunch, childStage, "", false); err != nil {
		t.Fatalf("AppendComposedSessionInstructions child: %v", err)
	}
	childRaw, err := os.ReadFile(filepath.Join(childStage, "AGENTS.md"))
	if err != nil {
		t.Fatalf("read child AGENTS.md: %v", err)
	}
	if strings.Contains(string(childRaw), orders) || strings.Contains(string(childRaw), core.StandingInstructionsHeading) {
		t.Fatalf("child staged AGENTS.md leaked standing instructions:\n%s", childRaw)
	}

	// A managed subagent launch carrying only MJ_SESSION_MANAGED_SUBAGENT=1
	// alongside a parent subagent policy must also never receive standing orders.
	envChildStage := t.TempDir()
	envChildLaunch := core.WorkerLaunchConfig{
		Harness:              core.HarnessKindOpenCode,
		Subagents:            policy,
		Environment:          map[string]string{core.SessionManagedSubagentEnv: "1"},
		StandingInstructions: &orders,
	}
	if err := AppendComposedSessionInstructions(&envChildLaunch, envChildStage, "", false); err != nil {
		t.Fatalf("AppendComposedSessionInstructions env child: %v", err)
	}
	envChildRaw, err := os.ReadFile(filepath.Join(envChildStage, "AGENTS.md"))
	if err != nil {
		t.Fatalf("read env child AGENTS.md: %v", err)
	}
	if strings.Contains(string(envChildRaw), orders) || strings.Contains(string(envChildRaw), core.StandingInstructionsHeading) {
		t.Fatalf("managed-subagent-env staged AGENTS.md leaked standing instructions:\n%s", envChildRaw)
	}
}
