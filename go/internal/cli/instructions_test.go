package cli

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/server"
)

func TestParseInstructionsCLIFlags(t *testing.T) {
	parsed, err := parseCommandLine([]string{"new", "--bundle", "app", "--instructions-file", "/tmp/orders.md"})
	if err != nil {
		t.Fatalf("parse mj new --instructions-file: %v", err)
	}
	newCmd, ok := parsed.command.(commandNew)
	if !ok {
		t.Fatalf("command = %T, want commandNew", parsed.command)
	}
	if newCmd.args.instructionsFile == nil || *newCmd.args.instructionsFile != "/tmp/orders.md" {
		t.Fatalf("instructionsFile = %v, want /tmp/orders.md", newCmd.args.instructionsFile)
	}

	parsed, err = parseCommandLine([]string{"instructions", "set", "--session", "sess-1", "--file", "/tmp/orders.md", "--restart", "--json"})
	if err != nil {
		t.Fatalf("parse mj instructions set: %v", err)
	}
	instCmd, ok := parsed.command.(commandInstructions)
	if !ok {
		t.Fatalf("command = %T, want commandInstructions", parsed.command)
	}
	setCmd, ok := instCmd.args.command.(instructionsCommandSet)
	if !ok {
		t.Fatalf("subcommand = %T, want instructionsCommandSet", instCmd.args.command)
	}
	if setCmd.session != "sess-1" || setCmd.file != "/tmp/orders.md" || !setCmd.restart || !setCmd.json {
		t.Fatalf("set args = %+v", setCmd)
	}

	parsed, err = parseCommandLine([]string{"instructions", "clear", "--session", "sess-1", "--restart"})
	if err != nil {
		t.Fatalf("parse mj instructions clear: %v", err)
	}
	clearCmd, ok := parsed.command.(commandInstructions).args.command.(instructionsCommandClear)
	if !ok || clearCmd.session != "sess-1" || !clearCmd.restart || clearCmd.json {
		t.Fatalf("clear args = %+v", clearCmd)
	}

	parsed, err = parseCommandLine([]string{"instructions", "show", "--session", "sess-1", "--json"})
	if err != nil {
		t.Fatalf("parse mj instructions show: %v", err)
	}
	showCmd, ok := parsed.command.(commandInstructions).args.command.(instructionsCommandShow)
	if !ok || showCmd.session != "sess-1" || !showCmd.json {
		t.Fatalf("show args = %+v", showCmd)
	}
}

func TestReadStandingInstructionsFileValidation(t *testing.T) {
	dir := t.TempDir()

	valid := filepath.Join(dir, "orders.md")
	if err := os.WriteFile(valid, []byte("Rule 1: Always delegate.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := readStandingInstructionsFile(valid)
	if err != nil || got != "Rule 1: Always delegate.\n" {
		t.Fatalf("valid file: got=%q err=%v", got, err)
	}

	oversized := filepath.Join(dir, "huge.md")
	if err := os.WriteFile(oversized, []byte(strings.Repeat("x", core.MaxStandingInstructionsBytes+1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readStandingInstructionsFile(oversized); err == nil || !strings.Contains(err.Error(), "limit") {
		t.Fatalf("oversized err = %v, want size limit error", err)
	}

	badUTF8 := filepath.Join(dir, "bad.bin")
	if err := os.WriteFile(badUTF8, []byte{0xff, 0xfe, 0x00}, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readStandingInstructionsFile(badUTF8); err == nil || !strings.Contains(err.Error(), "UTF-8") {
		t.Fatalf("bad utf8 err = %v, want UTF-8 error", err)
	}

	dash := "-"
	if _, err := readOptionalStandingInstructionsFile(&dash, &dash, nil); err == nil {
		t.Fatal("expected refusal when both prompt and --instructions-file read stdin")
	}

	if _, err := readStandingInstructionsFile(dir); err == nil || !strings.Contains(err.Error(), "directory") {
		t.Fatalf("directory err = %v, want directory error", err)
	}
}

func TestAPIClientSessionInstructionsRoundTrip(t *testing.T) {
	var stored *string
	var lastMethod, lastPath, lastQuery string
	var lastSetReq server.SetSessionInstructionsRequest

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastMethod = r.Method
		lastPath = r.URL.Path
		lastQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(server.APIVersionHeader, server.APIVersion)
		switch r.Method {
		case http.MethodGet:
			_ = json.NewEncoder(w).Encode(server.SessionInstructionsResponse{
				SessionID:    "sess-1",
				Instructions: stored,
			})
		case http.MethodPut:
			_ = json.NewDecoder(r.Body).Decode(&lastSetReq)
			text := lastSetReq.Instructions
			stored = &text
			_ = json.NewEncoder(w).Encode(server.SessionInstructionsResponse{
				SessionID:    "sess-1",
				Instructions: stored,
				Restarted:    lastSetReq.Restart,
			})
		case http.MethodDelete:
			stored = nil
			_ = json.NewEncoder(w).Encode(server.SessionInstructionsResponse{
				SessionID:    "sess-1",
				Instructions: nil,
				Restarted:    r.URL.Query().Get("restart") == "true",
			})
		}
	}))
	defer ts.Close()

	client := &apiClient{
		http:  ts.Client(),
		base:  ts.URL,
		token: "test-token",
	}
	ctx := context.Background()

	resp, err := client.setSessionInstructions(ctx, "sess-1", &server.SetSessionInstructionsRequest{
		Instructions: "Orders v1",
		Restart:      true,
	})
	if err != nil {
		t.Fatalf("set: %v", err)
	}
	if lastMethod != http.MethodPut || lastPath != "/api/v1/sessions/sess-1/instructions" || !resp.Restarted || resp.Instructions == nil || *resp.Instructions != "Orders v1" {
		t.Fatalf("unexpected set: method=%s path=%s resp=%+v", lastMethod, lastPath, resp)
	}

	resp, err = client.getSessionInstructions(ctx, "sess-1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if lastMethod != http.MethodGet || resp.Instructions == nil || *resp.Instructions != "Orders v1" {
		t.Fatalf("unexpected get: resp=%+v", resp)
	}

	resp, err = client.clearSessionInstructions(ctx, "sess-1", true)
	if err != nil {
		t.Fatalf("clear: %v", err)
	}
	if lastMethod != http.MethodDelete || lastQuery != "restart=true" || !resp.Restarted || resp.Instructions != nil {
		t.Fatalf("unexpected clear: method=%s query=%s resp=%+v", lastMethod, lastQuery, resp)
	}
}
