// Fork feature: `mj instructions` CLI subcommands and `--instructions-file`
// helper for per-session standing instructions (agent-face #186).

package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/charmbracelet/x/term"
	"github.com/spf13/cobra"

	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/l10n"
	"github.com/BrokkAi/mjolnir/go/internal/server"
)

const instructionsRestartTimeout = 300 * time.Second

// instructionsArgs are the arguments of `mj instructions`.
type instructionsArgs struct {
	command instructionsCommand
}

// instructionsCommand is a `mj instructions` subcommand.
//
//sumtype:decl
type instructionsCommand interface{ isInstructionsCommand() }

// instructionsCommandSet sets per-session standing instructions from a file.
type instructionsCommandSet struct {
	session string
	file    string
	restart bool
	json    bool
}

// instructionsCommandClear clears per-session standing instructions.
type instructionsCommandClear struct {
	session string
	restart bool
	json    bool
}

// instructionsCommandShow prints per-session standing instructions.
type instructionsCommandShow struct {
	session string
	json    bool
}

func (instructionsCommandSet) isInstructionsCommand()   {}
func (instructionsCommandClear) isInstructionsCommand() {}
func (instructionsCommandShow) isInstructionsCommand()  {}

func (args *instructionsArgs) bind(cmd *cobra.Command, run func() error) {
	meta := clapOf(cmd)

	var set instructionsCommandSet
	setCmd := subcommand("set", "Set standing instructions for a top-level session from a UTF-8 file")
	meta.subcommand(setCmd)
	setClap := clapOf(setCmd)
	setClap.option("session", sessionIDHelp, storeString(&set.session), required())
	setClap.option("file", "Read standing instructions from this UTF-8 file (`-` reads standard input; at most 64 KiB)", storeString(&set.file), required(), pathValue())
	setClap.flag(&set.restart, "restart", "Restart the running harness in place so the change takes effect immediately (refused while a turn is running)")
	setClap.flag(&set.json, "json", jsonHelp)
	leaf(setCmd, func() error {
		args.command = set
		return run()
	})

	var clear instructionsCommandClear
	clearCmd := subcommand("clear", "Clear standing instructions for a top-level session")
	meta.subcommand(clearCmd)
	clearClap := clapOf(clearCmd)
	clearClap.option("session", sessionIDHelp, storeString(&clear.session), required())
	clearClap.flag(&clear.restart, "restart", "Restart the running harness in place so the change takes effect immediately (refused while a turn is running)")
	clearClap.flag(&clear.json, "json", jsonHelp)
	leaf(clearCmd, func() error {
		args.command = clear
		return run()
	})

	var show instructionsCommandShow
	showCmd := subcommand("show", "Show standing instructions for a session")
	meta.subcommand(showCmd)
	showClap := clapOf(showCmd)
	showClap.option("session", sessionIDHelp, storeString(&show.session), required())
	showClap.flag(&show.json, "json", jsonHelp)
	leaf(showCmd, func() error {
		args.command = show
		return run()
	})

	group(cmd, true, nil)
}

func readStandingInstructionsFile(path string) (string, error) {
	var raw []byte
	if path == "-" {
		read, err := io.ReadAll(io.LimitReader(os.Stdin, core.MaxStandingInstructionsBytes+1))
		if err != nil {
			return "", l10n.Errorf("read instructions from standard input: %w", err)
		}
		raw = read
	} else {
		file, err := os.Open(path)
		if err != nil {
			return "", l10n.Errorf("read instructions file %s: %w", path, err)
		}
		defer func() { _ = file.Close() }()
		info, err := file.Stat()
		if err != nil {
			return "", l10n.Errorf("read instructions file %s: %w", path, err)
		}
		if info.IsDir() {
			return "", l10n.Errorf("read instructions file %s: is a directory", path)
		}
		if info.Mode().IsRegular() && info.Size() > core.MaxStandingInstructionsBytes {
			return "", fmt.Errorf("standing instructions exceed %d-byte limit (%d bytes)", core.MaxStandingInstructionsBytes, info.Size())
		}
		read, err := io.ReadAll(io.LimitReader(file, core.MaxStandingInstructionsBytes+1))
		if err != nil {
			return "", l10n.Errorf("read instructions file %s: %w", path, err)
		}
		raw = read
	}
	if len(raw) > core.MaxStandingInstructionsBytes {
		return "", fmt.Errorf("standing instructions exceed %d-byte limit", core.MaxStandingInstructionsBytes)
	}
	if !utf8.Valid(raw) {
		return "", l10n.Errorf("read instructions file %s: %w", path, errors.New("stream did not contain valid UTF-8")) //l10n:ignore standard UTF-8 error text
	}
	text := string(raw)
	if err := core.ValidateStandingInstructions(text); err != nil {
		return "", err
	}
	return text, nil
}

func readOptionalStandingInstructionsFile(path *string, promptArg *string, promptFile *string) (*string, error) {
	if path == nil {
		return nil, nil
	}
	if *path == "-" && ((promptArg != nil && *promptArg == "-") || (promptFile != nil && *promptFile == "-")) {
		return nil, l10n.Errorf("cannot read both the prompt and --instructions-file from standard input (`-`)")
	}
	text, err := readStandingInstructionsFile(*path)
	if err != nil {
		return nil, err
	}
	return &text, nil
}

func instructionsRun(ctx context.Context, args instructionsArgs) error {
	switch command := args.command.(type) {
	case instructionsCommandSet:
		return instructionsSet(ctx, command)
	case instructionsCommandClear:
		return instructionsClear(ctx, command)
	case instructionsCommandShow:
		return instructionsShow(ctx, command)
	}
	panic(fmt.Sprintf("instructionsRun: unknown subcommand %T", args.command))
}

func instructionsSet(ctx context.Context, args instructionsCommandSet) error {
	if args.json {
		speakEnglish()
	}
	text, err := readStandingInstructionsFile(args.file)
	if err != nil {
		return err
	}
	api, err := apiClientConnect(ctx)
	if err != nil {
		return err
	}
	resp, err := api.setSessionInstructions(ctx, args.session, &server.SetSessionInstructionsRequest{
		Instructions: text,
		Restart:      args.restart,
	})
	if err != nil {
		return err
	}
	if args.json {
		return printJSON(resp)
	}
	if resp.Restarted {
		fmt.Println(l10n.F("updated standing instructions for session %s and restarted harness", resp.SessionID))
	} else {
		fmt.Println(l10n.F("updated standing instructions for session %s (takes effect at the session's next harness start)", resp.SessionID))
	}
	return nil
}

func instructionsClear(ctx context.Context, args instructionsCommandClear) error {
	if args.json {
		speakEnglish()
	}
	api, err := apiClientConnect(ctx)
	if err != nil {
		return err
	}
	resp, err := api.clearSessionInstructions(ctx, args.session, args.restart)
	if err != nil {
		return err
	}
	if args.json {
		return printJSON(resp)
	}
	if resp.Restarted {
		fmt.Println(l10n.F("cleared standing instructions for session %s and restarted harness", resp.SessionID))
	} else {
		fmt.Println(l10n.F("cleared standing instructions for session %s (takes effect at the session's next harness start)", resp.SessionID))
	}
	return nil
}

func instructionsShow(ctx context.Context, args instructionsCommandShow) error {
	if args.json {
		speakEnglish()
	}
	api, err := apiClientConnect(ctx)
	if err != nil {
		return err
	}
	resp, err := api.getSessionInstructions(ctx, args.session)
	if err != nil {
		return err
	}
	if args.json {
		return printJSON(resp)
	}
	if resp.Instructions == nil {
		fmt.Println(l10n.F("no standing instructions set for session %s", resp.SessionID))
		return nil
	}
	if _, err := os.Stdout.WriteString(*resp.Instructions); err != nil {
		return err
	}
	if !strings.HasSuffix(*resp.Instructions, "\n") && term.IsTerminal(os.Stdout.Fd()) {
		if _, err := os.Stdout.WriteString("\n"); err != nil {
			return err
		}
	}
	return nil
}

func (c *apiClient) getSessionInstructions(ctx context.Context, sessionID string) (server.SessionInstructionsResponse, error) {
	request := newAPIRequest(http.MethodGet, c.url("/sessions/"+sessionID+"/instructions")).withTimeout(requestTimeout)
	response, err := c.send(ctx, request)
	if err != nil {
		return server.SessionInstructionsResponse{}, err
	}
	return apiDecode[server.SessionInstructionsResponse](response)
}

func (c *apiClient) setSessionInstructions(ctx context.Context, sessionID string, body *server.SetSessionInstructionsRequest) (server.SessionInstructionsResponse, error) {
	timeout := requestTimeout
	if body.Restart {
		timeout = instructionsRestartTimeout
	}
	built, err := newAPIRequest(http.MethodPut, c.url("/sessions/"+sessionID+"/instructions")).withJSON(body)
	if err != nil {
		return server.SessionInstructionsResponse{}, err
	}
	response, err := c.send(ctx, built.withTimeout(timeout))
	if err != nil {
		return server.SessionInstructionsResponse{}, err
	}
	return apiDecode[server.SessionInstructionsResponse](response)
}

func (c *apiClient) clearSessionInstructions(ctx context.Context, sessionID string, restart bool) (server.SessionInstructionsResponse, error) {
	timeout := requestTimeout
	req := newAPIRequest(http.MethodDelete, c.url("/sessions/"+sessionID+"/instructions"))
	if restart {
		timeout = instructionsRestartTimeout
		req.withQuery([2]string{"restart", "true"})
	}
	response, err := c.send(ctx, req.withTimeout(timeout))
	if err != nil {
		return server.SessionInstructionsResponse{}, err
	}
	return apiDecode[server.SessionInstructionsResponse](response)
}
