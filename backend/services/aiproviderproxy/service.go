package aiproviderproxy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
)

var ErrBusy = errors.New("another proxy operation is in progress")

const proxyOperationTimeout = 20 * time.Minute

type Action struct {
	Kind           string `json:"kind"`
	Name           string `json:"name"`
	URL            string `json:"url"`
	SubscriptionID string `json:"subscription_id"`
	NodeID         string `json:"node_id"`
	WarpPort       int    `json:"warp_port"`
	Team           string `json:"team"`
	Accepted       bool   `json:"accepted"`
}

type Service struct {
	ctx  context.Context
	repo repository.AIProviderProxyRepo

	mu              sync.Mutex
	state           repository.AIProviderProxyState
	initError       error
	runtimeError    string
	operation       *model.AIProviderProxyOperation
	release         coreRelease
	listener        net.Listener
	core            *coreProcess
	draining        bool
	connectionCount int
	idle            chan struct{}
	warpReadMu      sync.Mutex
	warpReadAt      time.Time
	warp            model.AIProviderProxyWarpStatus
	warpLogin       warpLogin
	warpConnections int
	warpIdle        chan struct{}
	warpCancelPipe  *os.File
}

func New(ctx context.Context, serve bool) *Service {
	s := &Service{ctx: ctx}
	s.repo, s.initError = repository.NewAIProviderProxyRepo()
	if s.initError == nil {
		s.state, s.initError = s.repo.Load()
	}
	if s.initError != nil || !serve {
		return s
	}
	if s.state.Port > 0 {
		s.mu.Lock()
		_, err := s.listenLocked()
		if err != nil {
			s.runtimeError = err.Error()
		}
		s.mu.Unlock()
	}
	if s.state.Enabled && s.listener != nil {
		_ = s.start(Action{Kind: "start"}, true)
	}
	if warpSupported() {
		go s.watchWarp()
	}
	context.AfterFunc(ctx, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.listener != nil {
			_ = s.listener.Close()
			s.listener = nil
		}
	})
	return s
}

func (s *Service) Summary() model.AIProviderProxySummary {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.summaryLocked()
}

func (s *Service) summaryLocked() model.AIProviderProxySummary {
	summary := model.AIProviderProxySummary{Status: "disabled", Enabled: s.state.Enabled, Error: s.runtimeError}
	if s.state.Port != 0 {
		summary.Address = fmt.Sprintf("http://127.0.0.1:%d", s.state.Port)
	}
	if s.state.Source == "warp" {
		summary.Source, summary.NodeName = "warp", "Cloudflare WARP"
	} else if s.state.Selection != nil {
		summary.NodeName = s.state.Selection.Node.Name
	}
	switch {
	case s.initError != nil:
		summary.Status, summary.Error = "error", s.initError.Error()
	case s.draining:
		summary.Status = "maintenance"
	case s.runtimeError != "":
		summary.Status = "error"
	case s.core != nil:
		summary.Status = "ready"
	case s.state.Enabled:
		summary.Status = "starting"
	case s.state.Source != "warp" && s.state.Version == "":
		summary.Status = "uninstalled"
	}
	return summary
}

func (s *Service) EnvAddress() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listener == nil {
		// Keep an opted-in AI Provider from falling back to a direct connection or
		// connecting to another process that took the saved port.
		return "http://127.0.0.1:0"
	}
	return "http://" + s.listener.Addr().String()
}

func (s *Service) Status() model.AIProviderProxyStatus {
	s.refreshWarp(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	status := model.AIProviderProxyStatus{
		AIProviderProxySummary: s.summaryLocked(), Version: s.state.Version,
		Subscriptions: make([]model.AIProviderProxySubscriptionStatus, 0, len(s.state.Subscriptions)),
	}
	if versionPatch(s.release.version) > versionPatch(s.state.Version) {
		status.AvailableVersion = s.release.version
	}
	if s.operation != nil {
		operation := *s.operation
		status.Operation = &operation
	}
	if warpSupported() {
		warp := s.warp
		warp.Port = s.warpPortLocked()
		if time.Now().Before(s.warpLogin.expires) {
			warp.LoginPending = true
			warp.LoginURL = s.warpLogin.url
		}
		status.Warp = &warp
	}
	selected := s.state.Selection
	if selected != nil {
		_, node := s.findNodeLocked(selected.Node.ID)
		status.SelectionOutdated = node == nil || node.Revision != selected.Node.Revision
	}
	for _, subscription := range s.state.Subscriptions {
		row := model.AIProviderProxySubscriptionStatus{
			ID: subscription.ID, Name: subscription.Name, UpdatedAt: subscription.UpdatedAt,
			Quota:  subscription.Quota,
			Issues: subscription.Issues, Changes: subscription.Changes, Error: subscription.Error,
			Nodes: make([]model.AIProviderProxyNodeStatus, 0, len(subscription.Nodes)),
		}
		for _, node := range subscription.Nodes {
			row.Nodes = append(row.Nodes, model.AIProviderProxyNodeStatus{
				ID: node.ID, Name: node.Name, Protocol: stringField(node.Options, "type"), Test: node.Test,
				Selected: selected != nil && selected.Node.ID == node.ID && node.Revision == selected.Node.Revision,
			})
		}
		status.Subscriptions = append(status.Subscriptions, row)
	}
	return status
}

func (s *Service) Start(action Action) error {
	return s.start(action, false)
}

func (s *Service) start(action Action, restoring bool) error {
	switch action.Kind {
	case "add":
		action.Name = displayName(action.Name)
		if action.Name == "" {
			return errors.New("subscription name is required")
		}
		source, err := subscriptionURL(action.URL)
		if err != nil {
			return err
		}
		action.URL = source.String()
	case "select":
		if action.NodeID == "" {
			return errors.New("node ID is required")
		}
	case "install", "check-update", "update", "uninstall", "refresh", "test", "start", "stop":
	case "warp-authorize", "warp-authorize-install", "warp-install", "warp-update", "warp-uninstall",
		"warp-register", "warp-login", "warp-logout",
		"warp-connect", "warp-disconnect", "warp-test", "warp-use", "warp-login-complete":
		if err := validateWarpAction(action); err != nil {
			return err
		}
	default:
		return errors.New("unknown proxy operation")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.initError != nil {
		return s.initError
	}
	if err := s.ctx.Err(); err != nil {
		return err
	}
	if s.operationRunningLocked() {
		return ErrBusy
	}
	if restoring && (!s.state.Enabled || s.core != nil) {
		return nil
	}
	s.operation = &model.AIProviderProxyOperation{ID: uuid.NewString(), Kind: action.Kind, Phase: "working"}
	go func() {
		ctx := s.ctx
		macOSWarpDownload := runtime.GOOS == "darwin" &&
			slices.Contains([]string{"warp-authorize-install", "warp-install", "warp-update"}, action.Kind)
		if !macOSWarpDownload {
			timed, cancel := context.WithTimeout(ctx, proxyOperationTimeout)
			defer cancel()
			ctx = timed
		}
		err := s.run(ctx, action)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.operation.Phase = "done"
		s.operation.CanCancel = false
		if errors.Is(err, errWarpDownloadCancelled) {
			s.operation.Cancelled = true
			return
		}
		if err != nil {
			s.operation.Phase, s.operation.Error = "failed", err.Error()
			if restoring && s.state.Enabled && s.core == nil {
				s.runtimeError = err.Error()
			}
		}
	}()
	return nil
}

func (s *Service) operationRunningLocked() bool {
	return s.operation != nil && s.operation.Phase != "done" && s.operation.Phase != "failed"
}

func (s *Service) progress(phase string, completed, total int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.operation.Phase, s.operation.Completed, s.operation.Total = phase, completed, total
	s.operation.CanCancel = false
}

func (s *Service) run(ctx context.Context, action Action) error {
	switch action.Kind {
	case "add":
		return s.add(ctx, action)
	case "refresh":
		return s.refresh(ctx, action.SubscriptionID)
	case "test":
		return s.test(ctx, action)
	case "start":
		s.mu.Lock()
		warp := s.state.Source == "warp"
		s.mu.Unlock()
		if warp {
			return s.testWarp(ctx, 0, true)
		}
		return s.selectNode(ctx, "")
	case "select":
		return s.selectNode(ctx, action.NodeID)
	case "stop":
		return s.stop()
	case "check-update":
		return s.checkUpdate(ctx)
	case "install", "update":
		return s.install(ctx, action.Kind == "update")
	case "uninstall":
		return s.uninstall(ctx)
	default:
		return s.runWarp(ctx, action)
	}
}

func (s *Service) saveLocked(next repository.AIProviderProxyState) error {
	if err := s.repo.Save(next); err != nil {
		return err
	}
	s.state = next
	return nil
}

func (s *Service) Delete(subID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.initError != nil {
		return s.initError
	}
	index := s.subscriptionIndexLocked(subID)
	if index < 0 {
		return errors.New("subscription does not exist")
	}
	next := s.state
	if next.Selection != nil && next.Selection.SubscriptionID == subID {
		if next.Enabled && next.Source != "warp" {
			return errors.New("switch nodes or stop the proxy before deleting its current subscription")
		}
		next.Selection = nil
	}
	next.Subscriptions = slices.Delete(slices.Clone(next.Subscriptions), index, index+1)
	return s.saveLocked(next)
}

func (s *Service) subscriptionIndexLocked(id string) int {
	return slices.IndexFunc(s.state.Subscriptions, func(subscription repository.AIProviderProxySubscription) bool {
		return subscription.ID == id
	})
}

func (s *Service) findNodeLocked(id string) (string, *repository.AIProviderProxyNode) {
	for _, subscription := range s.state.Subscriptions {
		for _, node := range subscription.Nodes {
			if node.ID == id {
				return subscription.ID, &node
			}
		}
	}
	return "", nil
}

func (s *Service) listenLocked() (int, error) {
	if s.listener != nil {
		return s.listener.Addr().(*net.TCPAddr).Port, nil
	}
	if err := s.ctx.Err(); err != nil {
		return 0, err
	}
	port := s.state.Port
	if port == 0 {
		port = preferredPort
	}
	listener, err := bindLoopback(port)
	if err != nil && s.state.Port == 0 {
		listener, err = bindLoopback(0)
	}
	if err != nil {
		return 0, fmt.Errorf("bind proxy address 127.0.0.1:%d: %w", port, err)
	}
	s.listener = listener
	go s.accept(listener)
	return listener.Addr().(*net.TCPAddr).Port, nil
}

func (s *Service) accept(listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		go s.serve(conn)
	}
}

func (s *Service) serve(conn net.Conn) {
	defer conn.Close()
	s.mu.Lock()
	core := s.core
	if core == nil || s.draining || (s.state.Source == "warp" && s.runtimeError != "") {
		s.mu.Unlock()
		writeUnavailable(conn)
		return
	}
	if s.connectionCount == 0 {
		s.idle = make(chan struct{})
	}
	s.connectionCount++
	core.connections++
	warp := core.done == nil
	if warp {
		if s.warpConnections == 0 {
			s.warpIdle = make(chan struct{})
		}
		s.warpConnections++
	}
	s.mu.Unlock()

	bridgeTCP(conn, core.address)

	s.mu.Lock()
	defer s.mu.Unlock()
	core.connections--
	s.connectionCount--
	if warp {
		s.warpConnections--
		if s.warpConnections == 0 {
			close(s.warpIdle)
			s.warpIdle = nil
		}
	}
	if s.connectionCount == 0 {
		close(s.idle)
	}
	if core.retired && core.connections == 0 {
		core.stop()
	}
}

func (s *Service) swapLocked(core *coreProcess) {
	if previous := s.core; previous != nil {
		previous.retired = true
		if previous.connections == 0 {
			previous.stop()
		}
	}
	s.core = core
	s.runtimeError = ""
	if core != nil && core.done != nil {
		go s.watchCore(core)
	}
}

func (s *Service) watchCore(core *coreProcess) {
	<-core.done
	s.mu.Lock()
	if s.core != core || s.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	s.core = nil
	s.runtimeError = fmt.Sprintf("Mihomo stopped unexpectedly: %v", core.exitError)
	s.mu.Unlock()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			s.mu.Lock()
			shouldRecover := s.state.Enabled && s.core == nil
			s.mu.Unlock()
			if !shouldRecover {
				return
			}
			if err := s.start(Action{Kind: "start"}, true); !errors.Is(err, ErrBusy) {
				return
			}
		}
	}
}

func (s *Service) startProcess(ctx context.Context, version string, node *repository.AIProviderProxyNode) (*coreProcess, error) {
	if versionPatch(version) < versionPatch(minimumVersion) {
		return nil, errors.New("install a supported version of Mihomo before testing or starting the proxy")
	}
	root := filepath.Join(s.repo.Dir, "core")
	binary := filepath.Join(s.repo.Dir, "bin", version, "mihomo")
	return startCore(ctx, s.ctx, root, binary, node)
}

func (s *Service) selectNode(ctx context.Context, nodeID string) error {
	s.mu.Lock()
	selection := s.state.Selection
	version := s.state.Version
	if nodeID != "" {
		sub, node := s.findNodeLocked(nodeID)
		selection = nil
		if node != nil {
			selection = &repository.AIProviderProxySelection{SubscriptionID: sub, Node: *node}
		}
	}
	s.mu.Unlock()
	if selection == nil {
		return errors.New("choose a node before starting the proxy")
	}
	core, err := s.startProcess(ctx, version, &selection.Node)
	if err != nil {
		return err
	}
	delay, probeErr := probeCore(ctx, core)
	result := makeTest(delay, probeErr)
	if probeErr != nil {
		core.close()
		s.recordTest(selection.SubscriptionID, selection.Node, result)
		s.mu.Lock()
		saveErr := s.repo.Save(s.state)
		s.mu.Unlock()
		return errors.Join(probeErr, saveErr)
	}
	s.recordTest(selection.SubscriptionID, selection.Node, result)

	s.mu.Lock()
	defer s.mu.Unlock()
	if nodeID != "" {
		_, node := s.findNodeLocked(nodeID)
		if node == nil || node.Revision != selection.Node.Revision {
			core.stop()
			return errors.New("selected node changed during verification")
		}
	} else if s.state.Selection != selection {
		core.stop()
		return errors.New("saved node changed during verification")
	}
	alreadyListening := s.listener != nil
	port, err := s.listenLocked()
	if err != nil {
		core.stop()
		s.runtimeError = err.Error()
		return err
	}
	next := s.state
	next.Port, next.Enabled, next.Selection = port, true, selection
	next.Source = ""
	if err := s.saveLocked(next); err != nil {
		core.stop()
		if !alreadyListening {
			_ = s.listener.Close()
			s.listener = nil
		}
		return err
	}
	s.swapLocked(core)
	return nil
}

func (s *Service) stop() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.state
	next.Enabled = false
	if err := s.saveLocked(next); err != nil {
		return err
	}
	s.swapLocked(nil)
	return nil
}

func (s *Service) drain(ctx context.Context) error {
	s.mu.Lock()
	s.draining = true
	idle := s.idle
	s.mu.Unlock()
	if idle == nil {
		return nil
	}
	s.progress("draining", 0, 0)
	select {
	case <-idle:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("wait for proxy connections to finish: %w", ctx.Err())
	}
}

func (s *Service) resume() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.draining = false
}

func (s *Service) checkUpdate(ctx context.Context) error {
	release, err := latestRelease(ctx)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.release = release
	return nil
}

func (s *Service) install(ctx context.Context, update bool) error {
	s.mu.Lock()
	current := s.state.Version
	release := s.release
	s.mu.Unlock()
	if !update && current != "" {
		return nil
	}
	if update && current == "" {
		return errors.New("install Mihomo before updating it")
	}
	var err error
	if !update {
		release, err = initialRelease()
	} else if release.version == "" {
		release, err = latestRelease(ctx)
	}
	if err != nil {
		return err
	}
	if versionPatch(release.version) <= versionPatch(current) {
		return nil
	}
	s.progress("downloading", 0, 0)
	binary, err := installBinary(ctx, filepath.Join(s.repo.Dir, "bin"), release)
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.RemoveAll(filepath.Dir(binary))
		}
	}()
	s.progress("verifying", 0, 0)
	s.mu.Lock()
	warp := s.state.Source == "warp"
	enabled, selection := s.state.Enabled && !warp, s.state.Selection
	s.mu.Unlock()
	var node *repository.AIProviderProxyNode
	if enabled && selection != nil {
		node = &selection.Node
	}
	candidate, err := s.startProcess(ctx, release.version, node)
	if err != nil {
		return err
	}
	defer func() {
		if !committed || !enabled {
			candidate.close()
		}
	}()
	if enabled {
		if _, err := probeCore(ctx, candidate); err != nil {
			return fmt.Errorf("verify proxy with updated Mihomo: %w", err)
		}
	}
	if !warp {
		defer s.resume()
		if err := s.drain(ctx); err != nil {
			return err
		}
	}
	s.mu.Lock()
	next := s.state
	next.Version = release.version
	if enabled {
		_, err = s.listenLocked()
	}
	if err == nil {
		err = s.saveLocked(next)
	}
	if err == nil {
		committed = true
		s.release = release
		if enabled {
			s.swapLocked(candidate)
		}
	}
	s.mu.Unlock()
	if err != nil {
		return err
	}
	if versionPatch(current) >= versionPatch(minimumVersion) {
		if err := os.RemoveAll(filepath.Join(s.repo.Dir, "bin", current)); err != nil {
			logger.Warnf(s.ctx, "remove prior managed Mihomo release: %v", err)
		}
	}
	return nil
}

func (s *Service) uninstall(ctx context.Context) error {
	s.mu.Lock()
	warp := s.state.Source == "warp"
	s.mu.Unlock()
	if warp {
		s.mu.Lock()
		next := s.state
		next.Version = ""
		err := s.saveLocked(next)
		s.mu.Unlock()
		if err != nil {
			return err
		}
		return os.RemoveAll(filepath.Join(s.repo.Dir, "bin"))
	}
	defer s.resume()
	if err := s.drain(ctx); err != nil {
		return err
	}
	s.mu.Lock()
	next := s.state
	next.Version, next.Enabled = "", false
	err := s.saveLocked(next)
	core := s.core
	if err == nil {
		s.swapLocked(nil)
	}
	s.mu.Unlock()
	if err != nil {
		return err
	}
	if core != nil {
		<-core.done
	}
	if err := os.RemoveAll(filepath.Join(s.repo.Dir, "bin")); err != nil {
		return fmt.Errorf("remove managed Mihomo installation: %w", err)
	}
	return nil
}
