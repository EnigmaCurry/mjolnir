// Fork E2E HTTP daemon check: exercises the full HTTP server -> ApiBackend ->
// RuntimeState -> RecoveryGate -> Controller stack (including live stand-in
// worker restart and HTTP destroy with a strict timeout) so any gate/admission
// leak in the HTTP-to-daemon seam fails immediately instead of hanging in
// "Waiting for update standing instructions to stop".

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/BrokkAi/mjolnir/go/internal/async"
	"github.com/BrokkAi/mjolnir/go/internal/controller"
	"github.com/BrokkAi/mjolnir/go/internal/core"
	"github.com/BrokkAi/mjolnir/go/internal/server"
	"github.com/BrokkAi/mjolnir/go/internal/sessionruntime"
	"github.com/BrokkAi/mjolnir/go/internal/store"
	"github.com/BrokkAi/mjolnir/go/internal/targets"
	"github.com/BrokkAi/mjolnir/go/internal/wiretypes"
	"github.com/BrokkAi/mjolnir/go/internal/worker"
)

// startLiveRelayHTTPServer wires the real server HTTP router, real ApiBackend,
// real RuntimeState (including RecoveryGate), and real ControllerActionDestroy
// dispatch without starting external harness quota refreshers.
func startLiveRelayHTTPServer(t *testing.T, state *RuntimeState) (string, <-chan error, func()) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	address := netip.MustParseAddrPort(listener.Addr().String())
	snapshots, err := state.subscribeBrowserViews()
	if err != nil {
		_ = listener.Close()
		t.Fatalf("subscribe browser views: %v", err)
	}
	actionTx, actionRx := async.NewMpsc[server.ControllerRequest](8)
	options, err := server.NewServerOptions(
		address,
		snapshots,
		state.browserConversations(),
		server.ServerRequests{ActionTx: actionTx},
		server.BrowserSource{
			Revisions: state.revisions.subscribe(),
			Views: func(cursor *wiretypes.RuntimeCursor) (server.BrowserViews, error) {
				return state.browserViews(cursor)
			},
		},
	)
	if err != nil {
		_ = listener.Close()
		t.Fatalf("NewServerOptions: %v", err)
	}
	options.SetLoopbackToken(testHTTPAPIToken)
	backend := NewApiBackend(state.sessionManager.Client(), noSessionStates, delegationExports{state})
	options.SetSubagentBackend(&backend)

	actionCtx, cancelActions := context.WithCancel(context.Background())
	actionsDone := make(chan struct{})
	destroyDone := make(chan error, 4)
	go func() {
		defer close(actionsDone)
		for {
			req, ok := actionRx.Recv(actionCtx)
			if !ok {
				return
			}
			switch action := req.Action.(type) {
			case server.ControllerActionDestroy:
				if req.Reply != nil {
					req.Reply.Send(server.AcceptedOutcome())
				}
				go func(sid string) {
					destroyDone <- state.ForceDestroySession(actionCtx, sid, controller.BranchDispositionKeep)
				}(action.SessionID)
			default:
				if req.Reply != nil {
					req.Reply.Send(server.ActionOutcomeFailed{Reference: fmt.Sprintf("unexpected-%T", req.Action)})
				}
			}
		}
	}()

	stopped := make(chan error, 1)
	go func() {
		stopped <- server.RunServerOnListener(context.Background(), options, listener)
	}()

	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			options.ShutdownCancel()
			if err := <-stopped; err != nil {
				t.Logf("server stopped with error: %v", err)
			}
			cancelActions()
			<-actionsDone
		})
	}
	t.Cleanup(stop)
	return "http://" + address.String(), destroyDone, stop
}

func startLiveDaemonHTTPServer(t *testing.T, state *RuntimeState) (string, func()) {
	t.Helper()
	remote, err := sessionruntime.SpawnRemoteSessionManager(t.Context())
	if err != nil {
		t.Fatalf("remote manager: %v", err)
	}
	t.Cleanup(remote.Shutdown.Close)
	updates, delegationUpdates := sessionruntime.DelegationChannel()
	shutdown, cancel := context.WithCancel(context.Background())
	services, delegation := delegationSpawn(state, remote.Control, *delegationUpdates, shutdown)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		cancel()
		t.Fatalf("listen: %v", err)
	}
	baseURL := "http://" + listener.Addr().String()
	_, task, err := startAPI(t.Context(), listener, testHTTPAPIToken, shutdown, remote.Control, state, services)
	if err != nil {
		_ = listener.Close()
		cancel()
		t.Fatalf("startAPI: %v", err)
	}
	var stopOnce sync.Once
	stop := func() {
		stopOnce.Do(func() {
			cancel()
			_ = updates
			_, _ = task.Join(context.Background())
			_, _ = delegation.Join(context.Background())
			<-services.quotaRefresherStopped
		})
	}
	t.Cleanup(stop)
	return baseURL, stop
}

func doDaemonHTTP(t *testing.T, ctx context.Context, method, url string, body any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, reader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, url, err)
	}
	req.Header.Set("Authorization", "Bearer "+testHTTPAPIToken)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, url, err)
	}
	return resp.StatusCode, respBody
}

func waitForSessionGoneOverHTTP(t *testing.T, ctx context.Context, state *RuntimeState, baseURL, sessionID string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		status, body := doDaemonHTTP(t, ctx, http.MethodGet, baseURL+"/api/v1/sessions/"+sessionID, nil)
		if status == http.StatusNotFound {
			return
		}
		if time.Now().After(deadline) {
			var notices []string
			for _, op := range state.ActiveLifecycles() {
				notice := ""
				if op.Notice != nil {
					notice = *op.Notice
				}
				notices = append(notices, fmt.Sprintf("%s(kind=%s,notice=%q)", op.SessionID, op.Kind, notice))
			}
			t.Fatalf("session %s still present after HTTP destroy (%v timeout); last GET status=%d body=%s active_lifecycles=%v",
				sessionID, timeout, status, string(body), notices)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func TestStandingGateCheckHTTPSetInstructionsThenDestroyCompletes(t *testing.T) {
	skipLocalBareOnWindows(t)
	if !startupPromptTestStore(t) {
		return
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	cfg := runtimeTestConfig()
	bundle := cfg.Bundles["project"]
	bundle.Repositories[0].Destination = "main"
	cfg.Bundles["project"] = bundle
	if err := cfg.Save(); err != nil {
		t.Fatalf("save config: %v", err)
	}

	sDestroy := runtimeTestSession("http-e2e-destroy", core.DefaultWorkspaceID, core.SessionStateStopped)
	sCRUD := runtimeTestSession("http-e2e-crud", core.DefaultWorkspaceID, core.SessionStateStopped)
	for _, s := range []*core.SessionRecord{&sDestroy, &sCRUD} {
		if err := store.SaveSession(s); err != nil {
			t.Fatalf("save session %s: %v", s.ID, err)
		}
	}

	state := testRuntimeStateLoadingTheStore(t)
	if err := state.ReloadController(ctx); err != nil {
		t.Fatalf("reload controller: %v", err)
	}
	baseURL, _ := startLiveDaemonHTTPServer(t, state)

	// 1. Live incident reproducer: single PUT /instructions followed immediately by HTTP destroy.
	status, body := doDaemonHTTP(t, ctx, http.MethodGet, baseURL+"/api/v1/sessions/"+sDestroy.ID+"/instructions", nil)
	if status != http.StatusOK {
		t.Fatalf("GET initial instructions: status=%d body=%s", status, body)
	}
	status, body = doDaemonHTTP(t, ctx, http.MethodPut, baseURL+"/api/v1/sessions/"+sDestroy.ID+"/instructions",
		server.SetSessionInstructionsRequest{Instructions: "Standing orders before HTTP destroy.", Restart: false})
	if status != http.StatusOK {
		t.Fatalf("PUT instructions: status=%d body=%s", status, body)
	}
	var putResp server.SessionInstructionsResponse
	if err := json.Unmarshal(body, &putResp); err != nil {
		t.Fatalf("decode PUT response: %v (%s)", err, body)
	}
	if putResp.Instructions == nil || *putResp.Instructions != "Standing orders before HTTP destroy." || putResp.Restarted {
		t.Fatalf("unexpected PUT response: %+v", putResp)
	}

	sidecar := core.CurrentDataLayout().SessionStandingInstructions(sDestroy.ID)
	if _, err := os.Stat(sidecar); err != nil {
		t.Fatalf("sidecar missing after HTTP PUT: %v", err)
	}

	status, body = doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/sessions/"+sDestroy.ID+"/destroy", map[string]any{})
	if status != http.StatusAccepted && status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("POST destroy: status=%d body=%s", status, body)
	}
	waitForSessionGoneOverHTTP(t, ctx, state, baseURL, sDestroy.ID, 5*time.Second)
	if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
		t.Fatalf("sidecar still exists after HTTP destroy: %v", err)
	}

	// 2. Back-to-back HTTP PUT -> PUT -> DELETE -> destroy on a second session.
	for i, text := range []string{"HTTP orders v1.", "HTTP orders v2."} {
		status, body = doDaemonHTTP(t, ctx, http.MethodPut, baseURL+"/api/v1/sessions/"+sCRUD.ID+"/instructions",
			server.SetSessionInstructionsRequest{Instructions: text, Restart: false})
		if status != http.StatusOK {
			t.Fatalf("PUT #%d instructions: status=%d body=%s", i+1, status, body)
		}
	}
	status, body = doDaemonHTTP(t, ctx, http.MethodDelete, baseURL+"/api/v1/sessions/"+sCRUD.ID+"/instructions", nil)
	if status != http.StatusOK {
		t.Fatalf("DELETE instructions: status=%d body=%s", status, body)
	}
	status, body = doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/sessions/"+sCRUD.ID+"/destroy", map[string]any{})
	if status != http.StatusAccepted && status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("POST destroy on crud session: status=%d body=%s", status, body)
	}
	waitForSessionGoneOverHTTP(t, ctx, state, baseURL, sCRUD.ID, 5*time.Second)
}

func TestStandingGateCheckHTTPLiveRestartInstructionsThenDestroyCompletes(t *testing.T) {
	skipLocalBareOnWindows(t)
	const childEnv = "MJ_TEST_STANDING_HTTP_LIVE_E2E_CHILD"
	if os.Getenv(childEnv) == "" {
		dir := t.TempDir()
		home := filepath.Join(dir, "home")
		if err := os.MkdirAll(home, 0o755); err != nil {
			t.Fatal(err)
		}
		runIsolatedChild(t, targets.NewIsolatedTest(targets.TestName(daemonTestsModule, t.Name())).
			Env(childEnv, "1").
			IsolatedStore(dir).
			Env(core.SessionIndexEnv, filepath.Join(dir, "sessionwiki")).
			Env("HOME", home).
			Env("XDG_DATA_HOME", filepath.Join(home, ".local/share")).
			Env("XDG_CONFIG_HOME", filepath.Join(home, ".config")).
			Env(core.LatchRelayMaxProtocol, strconv.FormatUint(uint64(core.RelayProtocolVersion), 10)))
		return
	}

	writer := store.InstallIsolatedTestWriter()
	t.Cleanup(func() {
		if err := writer.Shutdown(); err != nil {
			t.Errorf("shutdown isolated writer: %v", err)
		}
	})

	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	fixture := controller.TestFixturesInPlaceFixture(core.HarnessKindClaude, core.HarnessKindCodex)
	defer fixture.Drop()
	relayRoot := worker.SeedSourceRelay(fixture.WorkerRoot)

	if err := fixture.Controller.Config.Save(); err != nil {
		t.Fatalf("save fixture config: %v", err)
	}
	session := fixture.Controller.State.Sessions.GetShared(core.LatchRelaySession)
	if session == nil {
		t.Fatal("fixture missing LatchRelaySession")
	}
	if err := store.SaveSession(session); err != nil {
		t.Fatalf("save fixture session: %v", err)
	}

	channels := controller.StartSourceRelayManager(ctx, relayRoot)
	defer func() {
		if err := channels.Shutdown.Shutdown(ctx); err != nil {
			t.Errorf("shutdown relay manager: %v", err)
		}
	}()

	upgrades := WorkerUpgradeCoordinatorSpawn(channels.Control, channels.Control.SessionGate)
	state := runtimeStateNewWithControllerLoader(
		channels.Control,
		fixture.Controller,
		channels.Control.SessionGate,
		upgrades.Observer(),
		nil,
		controller.ControllerLoad,
	)
	if err := state.ReloadController(ctx); err != nil {
		t.Fatalf("reload controller: %v", err)
	}
	baseURL, destroyDone, stopHTTP := startLiveRelayHTTPServer(t, state)
	defer stopHTTP()
	sid := core.LatchRelaySession

	// 1. Live HTTP PUT with restart=true.
	status, body := doDaemonHTTP(t, ctx, http.MethodPut, baseURL+"/api/v1/sessions/"+sid+"/instructions",
		server.SetSessionInstructionsRequest{Instructions: "Live HTTP standing orders v1.", Restart: true})
	if status != http.StatusOK {
		t.Fatalf("HTTP live PUT --restart v1: status=%d body=%s", status, body)
	}
	var putResp server.SessionInstructionsResponse
	if err := json.Unmarshal(body, &putResp); err != nil {
		t.Fatalf("decode live PUT v1: %v (%s)", err, body)
	}
	if !putResp.Restarted || putResp.Instructions == nil || *putResp.Instructions != "Live HTTP standing orders v1." {
		t.Fatalf("unexpected live PUT v1 response: %+v", putResp)
	}
	waitSessionGateFree(t, state, sid, "after HTTP live PUT --restart v1")

	// 2. Live HTTP DELETE with ?restart=true immediately after.
	status, body = doDaemonHTTP(t, ctx, http.MethodDelete, fmt.Sprintf("%s/api/v1/sessions/%s/instructions?restart=true", baseURL, sid), nil)
	if status != http.StatusOK {
		t.Fatalf("HTTP live DELETE --restart: status=%d body=%s", status, body)
	}
	waitSessionGateFree(t, state, sid, "after HTTP live DELETE --restart")

	// 3. Re-set with restart=true, then destroy over HTTP (without waiting on the
	//    gate first — EnterForeground waits out any transient lease return, and
	//    hangs forever if "update standing instructions" leaked).
	status, body = doDaemonHTTP(t, ctx, http.MethodPut, baseURL+"/api/v1/sessions/"+sid+"/instructions",
		server.SetSessionInstructionsRequest{Instructions: "Live HTTP standing orders before destroy.", Restart: true})
	if status != http.StatusOK {
		t.Fatalf("HTTP live PUT --restart v2: status=%d body=%s", status, body)
	}
	status, body = doDaemonHTTP(t, ctx, http.MethodPost, baseURL+"/api/v1/sessions/"+sid+"/destroy", map[string]any{})
	if status != http.StatusAccepted && status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("HTTP POST destroy after live reload: status=%d body=%s", status, body)
	}
	select {
	case err := <-destroyDone:
		if err != nil {
			t.Fatalf("ForceDestroySession triggered over HTTP failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		var notices []string
		for _, op := range state.ActiveLifecycles() {
			notice := ""
			if op.Notice != nil {
				notice = *op.Notice
			}
			notices = append(notices, fmt.Sprintf("%s(kind=%s,notice=%q)", op.SessionID, op.Kind, notice))
		}
		t.Fatalf("HTTP destroy hung on %s after live PUT --restart (active_lifecycles=%v)", sid, notices)
	}

	// Confirm session row and sidecar are gone.
	if rec, err := store.LoadSessionRecord(sid); err != nil || rec != nil {
		t.Fatalf("session record after HTTP destroy = (%+v, %v), want (nil, nil)", rec, err)
	}
	sidecar := core.CurrentDataLayout().SessionStandingInstructions(sid)
	if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
		t.Fatalf("sidecar still exists after live HTTP destroy: %v", err)
	}
	for _, op := range state.ActiveLifecycles() {
		if op.SessionID == sid && op.Notice != nil && strings.Contains(*op.Notice, "update standing instructions") {
			t.Fatalf("leaked lifecycle waiting on standing instructions: %+v (%q)", op, *op.Notice)
		}
	}
}
