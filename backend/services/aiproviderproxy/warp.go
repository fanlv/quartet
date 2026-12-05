package aiproviderproxy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/types/model"
)

const (
	defaultWarpPort    = 40000
	warpManagerPath    = "/etc/quartet/warp-manager"
	warpManagerVersion = "quartet-warp-progress-v3"
	warpTraceURL       = "https://www.cloudflare.com/cdn-cgi/trace"
)

var errWarpAuthorizationUnavailable = errors.New("authorize the Quartet WARP manager in a terminal on the backend host when a macOS desktop session is unavailable")
var errWarpDownloadCancelled = errors.New("Cloudflare WARP download cancelled")

var (
	warpTeamPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
	warpVersion     = regexp.MustCompile(`\d{4}\.\d+\.\d+\.\d+`)
	warpURL         = regexp.MustCompile(`(?:https|com\.cloudflare\.warp)://[^\s<>"']+`)
)

type warpLogin struct {
	team    string
	url     string
	expires time.Time
}

type warpSettings struct {
	mode     string
	protocol string
	port     int
}

func warpSupported() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "linux"
}

func validateWarpAction(action Action) error {
	if !warpSupported() {
		return errors.New("Cloudflare WARP management requires a macOS or Linux backend")
	}
	if action.WarpPort < 0 || action.WarpPort > 65535 {
		return errors.New("WARP proxy port must be between 1 and 65535")
	}
	if (action.Kind == "warp-register" || action.Kind == "warp-login") && !action.Accepted {
		return errors.New("accept the Cloudflare terms and privacy policy before registering the device")
	}
	if action.Kind == "warp-login" && !warpTeamPattern.MatchString(action.Team) {
		return errors.New("enter a valid Cloudflare Zero Trust team name")
	}
	if action.Kind == "warp-login-complete" && len(action.URL) > 8192 {
		return errors.New("invalid Cloudflare authorization link")
	}
	return nil
}

func (s *Service) warpPortLocked() int {
	if s.state.WarpPort > 0 {
		return s.state.WarpPort
	}
	return defaultWarpPort
}

func (s *Service) warpAddressLocked(port int) (string, int, error) {
	if port == 0 {
		port = s.warpPortLocked()
	}
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	if s.listener != nil && address == s.listener.Addr().String() {
		return "", 0, fmt.Errorf("WARP port %d conflicts with the Quartet proxy listener", port)
	}
	return address, port, nil
}

func findWarpCLI() (string, error) {
	if runtime.GOOS == "darwin" {
		const bundled = "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli"
		if info, err := os.Stat(bundled); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return bundled, nil
		}
	}
	return executil.LookPath("warp-cli")
}

func warpCommand(ctx context.Context, binary string, args ...string) *exec.Cmd {
	cmd := executil.CommandContext(ctx, binary, args...)
	executil.ConfigureProcessTreeCancellation(cmd)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	return cmd
}

func runWarpCommand(ctx context.Context, binary string, args ...string) (string, error) {
	cmd := warpCommand(ctx, binary, args...)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func warpCommandError(operation, output string, err error) error {
	output = warpURL.ReplaceAllString(output, "[URL redacted]")
	if output != "" {
		return fmt.Errorf("%s: %w\n%s", operation, err, output)
	}
	return fmt.Errorf("%s: %w", operation, err)
}

func callWarp(ctx context.Context, cli, operation string, args ...string) error {
	output, err := runWarpCommand(ctx, cli, append([]string{"--accept-tos"}, args...)...)
	if err != nil {
		return warpCommandError(operation, output, err)
	}
	return nil
}

func readWarpRegistration(ctx context.Context, cli string) (bool, string) {
	output, err := runWarpCommand(ctx, cli, "registration", "show")
	if err != nil || output == "" || strings.Contains(strings.ToLower(output), "registration missing") {
		return false, ""
	}
	for _, line := range strings.Split(output, "\n") {
		if _, value, ok := strings.Cut(line, "Account type:"); ok {
			switch strings.TrimSpace(strings.ToLower(value)) {
			case "free":
				return true, "free"
			case "unlimited":
				return true, "unlimited"
			case "team", "teams", "organization", "zero trust":
				return true, "organization"
			}
		}
	}
	return true, ""
}

func readWarpSettings(ctx context.Context, cli string) (warpSettings, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	output, err := runWarpCommand(ctx, cli, "settings")
	if err != nil {
		return warpSettings{}, warpCommandError("read Cloudflare WARP settings", output, err)
	}
	var settings warpSettings
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "(") {
			_, line, _ = strings.Cut(line, ")")
		}
		label, value, _ := strings.Cut(strings.TrimSpace(line), ":")
		value = strings.TrimSpace(value)
		switch label {
		case "Mode":
			settings.mode = value
			if rawPort, ok := strings.CutPrefix(value, "WarpProxy on port "); ok {
				if port, err := strconv.Atoi(rawPort); err == nil && port >= 1 && port <= 65535 {
					settings.mode, settings.port = "WarpProxy", port
				}
			}
		case "WARP tunnel protocol":
			settings.protocol = value
		}
	}
	return settings, nil
}

func (settings warpSettings) localProxy() bool {
	return settings.mode == "WarpProxy" && strings.EqualFold(settings.protocol, "MASQUE")
}

func (settings warpSettings) requireLocalProxy(port int) error {
	if !settings.localProxy() {
		return fmt.Errorf("Cloudflare WARP requires Local Proxy mode and the MASQUE tunnel protocol (reported mode %q, protocol %q). Configure these on the backend host or in its Zero Trust device profile", settings.mode, settings.protocol)
	}
	if settings.port != 0 && settings.port != port {
		return fmt.Errorf("Cloudflare WARP is configured for local proxy port %d. Select that port in Quartet", settings.port)
	}
	return nil
}

func readWarpConnected(ctx context.Context, cli string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	output, err := runWarpCommand(ctx, cli, "status")
	if err != nil {
		return false, warpCommandError("read Cloudflare WARP connection status", output, err)
	}
	return strings.HasPrefix(output, "Status update: Connected\n") || output == "Status update: Connected" || output == "Connected", nil
}

func checkWarpManager(ctx context.Context) (current bool, err error) {
	if _, err := os.Stat(warpManagerPath); err != nil {
		return false, err
	}
	output, err := runWarpCommand(ctx, "/usr/bin/sudo", "-n", "--", warpManagerPath, "check")
	if err != nil {
		return false, warpCommandError("check Quartet WARP manager authorization", output, err)
	}
	return runtime.GOOS != "darwin" || output == warpManagerVersion, nil
}

func (s *Service) refreshWarp(force bool) {
	if !warpSupported() {
		return
	}
	s.warpReadMu.Lock()
	defer s.warpReadMu.Unlock()
	if !force && time.Now().Before(s.warpReadAt) {
		return
	}
	ctx, cancel := context.WithTimeout(s.ctx, 2500*time.Millisecond)
	defer cancel()
	var status model.AIProviderProxyWarpStatus
	managerCurrent, managerErr := checkWarpManager(ctx)
	status.Manager = managerErr == nil
	status.ManagerNeedsUpdate = status.Manager && !managerCurrent
	status.CanAuthorize = (!status.Manager || status.ManagerNeedsUpdate) && canAuthorizeWarpManager(ctx)
	if cli, err := findWarpCLI(); err == nil {
		if output, err := runWarpCommand(ctx, cli, "--version"); err == nil {
			status.Version = warpVersion.FindString(output)
			if status.Version == "" {
				status.Version = warpURL.ReplaceAllString(output, "[URL redacted]")
			}
		} else {
			status.Error = warpCommandError("read Cloudflare WARP version", output, err).Error()
		}
		status.Connected, _ = readWarpConnected(ctx, cli)
		status.Registered, status.Account = readWarpRegistration(ctx, cli)
		if settings, err := readWarpSettings(ctx, cli); err == nil {
			status.LocalProxy, status.LocalProxyPort = settings.localProxy(), settings.port
		} else if status.Error == "" && status.Registered {
			status.Error = err.Error()
		}
	}
	s.mu.Lock()
	if status.Connected && status.LocalProxy && status.LocalProxyPort == s.warp.LocalProxyPort {
		status.LatencyMS = s.warp.LatencyMS
	}
	s.warp = status
	if status.Registered || time.Now().After(s.warpLogin.expires) {
		s.warpLogin = warpLogin{}
	}
	s.mu.Unlock()
	s.warpReadAt = time.Now().Add(3 * time.Second)
}

func (s *Service) runWarp(ctx context.Context, action Action) error {
	defer s.refreshWarp(true)
	switch action.Kind {
	case "warp-test", "warp-use":
		return s.testWarp(ctx, action.WarpPort, action.Kind == "warp-use")
	case "warp-authorize", "warp-authorize-install":
		if current, err := checkWarpManager(ctx); err != nil || !current {
			s.progress("authorizing", 0, 0)
			if err := authorizeWarpManager(ctx); err != nil {
				return err
			}
			current, err := checkWarpManager(ctx)
			if err != nil {
				return err
			}
			if !current {
				return errors.New("the Quartet WARP manager did not update")
			}
		}
		if action.Kind == "warp-authorize-install" {
			return s.manageWarpPackage(ctx, "warp-install")
		}
		return nil
	case "warp-install", "warp-update", "warp-uninstall":
		return s.manageWarpPackage(ctx, action.Kind)
	}
	cli, err := findWarpCLI()
	if err != nil {
		return fmt.Errorf("install Cloudflare WARP before managing its connection: %w", err)
	}
	commandCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	switch action.Kind {
	case "warp-register":
		return callWarp(commandCtx, cli, "register Cloudflare WARP device", "registration", "new")
	case "warp-login":
		return s.beginWarpLogin(commandCtx, cli, action.Team)
	case "warp-login-complete":
		return s.completeWarpLogin(commandCtx, cli, action.URL)
	case "warp-connect":
		return s.connectWarp(commandCtx, cli, action.WarpPort)
	case "warp-disconnect", "warp-logout":
		return s.pauseWarp(ctx, true, func() error {
			commandCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
			defer cancel()
			if action.Kind == "warp-logout" {
				return callWarp(commandCtx, cli, "remove Cloudflare WARP registration", "registration", "delete")
			}
			return callWarp(commandCtx, cli, "disconnect Cloudflare WARP", "disconnect")
		})
	default:
		return errors.New("unknown WARP operation")
	}
}

func (s *Service) beginWarpLogin(ctx context.Context, cli, team string) error {
	s.mu.Lock()
	s.warpLogin = warpLogin{}
	s.mu.Unlock()

	output, err := runWarpCommand(ctx, cli, "--accept-tos", "registration", "new", team)
	for _, match := range warpURL.FindAllString(output, -1) {
		parsed, parseErr := url.Parse(match)
		if parseErr == nil && parsed.Scheme == "https" && parsed.Host == team+".cloudflareaccess.com" &&
			parsed.User == nil && parsed.Path == "/warp" && parsed.Fragment == "" {
			s.mu.Lock()
			s.warpLogin = warpLogin{team: team, url: match, expires: time.Now().Add(10 * time.Minute)}
			s.mu.Unlock()
			return nil
		}
	}
	if err == nil {
		if registered, _ := readWarpRegistration(ctx, cli); registered {
			return nil
		}
		err = errors.New("warp-cli did not return a Cloudflare login URL")
	}
	return warpCommandError("start Cloudflare Zero Trust sign-in", output, err)
}

func (s *Service) completeWarpLogin(ctx context.Context, cli, value string) error {
	s.mu.Lock()
	login := s.warpLogin
	s.mu.Unlock()
	parsed, err := url.Parse(strings.TrimSpace(value))
	if login.team == "" || time.Now().After(login.expires) || err != nil || parsed.Scheme != "com.cloudflare.warp" ||
		parsed.Host != login.team+".cloudflareaccess.com" || parsed.Path != "/auth" || parsed.User != nil ||
		parsed.Fragment != "" || parsed.Query().Get("token") == "" {
		return errors.New("enter the Cloudflare authorization link for the current sign-in")
	}
	output, err := runWarpCommand(ctx, cli, "--accept-tos", "registration", "token", parsed.String())
	if err != nil {
		output = strings.ReplaceAll(output, parsed.Query().Get("token"), "[token redacted]")
		return warpCommandError("complete Cloudflare Zero Trust sign-in", output, err)
	}
	registered, _ := readWarpRegistration(ctx, cli)
	if !registered {
		return errors.New("Cloudflare WARP has not confirmed device registration")
	}
	return nil
}

func (s *Service) connectWarp(ctx context.Context, cli string, requestedPort int) error {
	s.mu.Lock()
	address, port, err := s.warpAddressLocked(requestedPort)
	active := s.state.Source == "warp" && s.state.Enabled
	currentPort := s.warpPortLocked()
	s.mu.Unlock()
	if err != nil {
		return err
	}
	if active && port != currentPort {
		return errors.New("stop the Quartet proxy before changing the active WARP port")
	}
	registered, account := readWarpRegistration(ctx, cli)
	if !registered {
		return errors.New("register the Cloudflare WARP device before connecting")
	}
	connected, err := readWarpConnected(ctx, cli)
	if err != nil {
		return err
	}
	settings, err := readWarpSettings(ctx, cli)
	if err != nil {
		return err
	}
	if !connected && (account == "free" || account == "unlimited") && (!settings.localProxy() || settings.port != port) {
		if err := configurePersonalWarpProxy(ctx, cli, settings, port); err != nil {
			return err
		}
		settings, err = readWarpSettings(ctx, cli)
		if err != nil {
			return err
		}
	}
	if err := settings.requireLocalProxy(port); err != nil {
		return err
	}
	if !connected {
		if err := callWarp(ctx, cli, "connect Cloudflare WARP Local Proxy", "connect"); err != nil {
			return err
		}
	}
	delay, err := awaitWarp(ctx, address)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.state
	next.WarpPort = port
	if err := s.saveLocked(next); err != nil {
		return err
	}
	s.warp.LocalProxyPort, s.warp.LatencyMS = settings.port, &delay
	return nil
}

func configurePersonalWarpProxy(ctx context.Context, cli string, settings warpSettings, port int) error {
	if !strings.EqualFold(settings.protocol, "MASQUE") {
		if err := callWarp(ctx, cli, "set Cloudflare WARP tunnel protocol to MASQUE", "tunnel", "protocol", "set", "MASQUE"); err != nil {
			return err
		}
	}
	if settings.mode != "WarpProxy" {
		if err := callWarp(ctx, cli, "enable Cloudflare WARP Local Proxy mode", "mode", "proxy"); err != nil {
			return err
		}
	}
	if settings.port != port {
		return callWarp(ctx, cli, "set Cloudflare WARP proxy port", "proxy", "port", strconv.Itoa(port))
	}
	return nil
}

func (s *Service) manageWarpPackage(ctx context.Context, action string) error {
	kind := strings.TrimPrefix(action, "warp-")
	run := func() error { return s.runWarpPackageCommand(ctx, kind) }
	if kind == "install" {
		return run()
	}
	return s.pauseWarp(ctx, kind == "uninstall", run)
}

func (s *Service) CancelWarpDownload(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.operation == nil || s.operation.ID != id {
		return errors.New("the WARP download has changed")
	}
	if s.operation.Phase == "cancelling" || s.operation.Cancelled {
		return nil
	}
	if !s.operation.CanCancel || s.warpCancelPipe == nil {
		return errors.New("this WARP download can no longer be cancelled")
	}
	if _, err := s.warpCancelPipe.WriteString("cancel\n"); err != nil {
		return fmt.Errorf("cancel Cloudflare WARP download: %w", err)
	}
	s.operation.Phase, s.operation.CanCancel = "cancelling", false
	return nil
}

func (s *Service) runWarpPackageCommand(ctx context.Context, kind string) error {
	s.progress("working", 0, 0)
	cmd := warpCommand(ctx, "/usr/bin/sudo", "-n", "--", warpManagerPath, kind)
	var stdin *os.File
	if runtime.GOOS == "darwin" && kind != "uninstall" {
		reader, writer, err := os.Pipe()
		if err != nil {
			return fmt.Errorf("open WARP download control pipe: %w", err)
		}
		stdin, cmd.Stdin = reader, reader
		s.mu.Lock()
		s.warpCancelPipe = writer
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			s.warpCancelPipe = nil
			s.operation.CanCancel = false
			s.mu.Unlock()
			_ = writer.Close()
		}()
	}

	cancelReady, cancelled := false, false
	output := &warpPackageOutput{progress: func(phase string, completed, total int) {
		switch phase {
		case "download-ready":
			cancelReady, phase = true, "downloading"
		case "cancelled":
			cancelled = true
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if phase == "downloading" && s.operation.Phase == "cancelling" {
			phase = "cancelling"
		}
		s.operation.Phase, s.operation.Completed, s.operation.Total = phase, completed, total
		s.operation.CanCancel = phase == "downloading" && cancelReady && stdin != nil
	}}
	cmd.Stdout, cmd.Stderr = output, output
	err := cmd.Start()
	if stdin != nil {
		_ = stdin.Close()
	}
	if err == nil {
		err = cmd.Wait()
	}
	if err != nil {
		output.diagnostics.Write(output.line)
		return warpCommandError("Cloudflare WARP "+kind, strings.TrimSpace(output.diagnostics.String()), err)
	}
	if cancelled {
		return errWarpDownloadCancelled
	}
	if _, err := findWarpCLI(); (kind == "uninstall") == (err == nil) {
		return fmt.Errorf("Cloudflare WARP installation state did not change as expected after %s", kind)
	}
	return nil
}

// The manager reports newline-delimited progress alongside its command output.
// Retain the full diagnostic output, including lines split across writes.
type warpPackageOutput struct {
	progress    func(phase string, completed, total int)
	diagnostics bytes.Buffer
	line        []byte
}

func (o *warpPackageOutput) Write(data []byte) (int, error) {
	size := len(data)
	for len(data) > 0 {
		line, rest, complete := bytes.Cut(data, []byte{'\n'})
		o.line = append(o.line, line...)
		if !complete {
			break
		}
		if !o.readProgress() {
			o.diagnostics.Write(o.line)
			o.diagnostics.WriteByte('\n')
		}
		o.line = o.line[:0]
		data = rest
	}
	return size, nil
}

func (o *warpPackageOutput) readProgress() bool {
	payload, ok := bytes.CutPrefix(o.line, []byte("quartet-warp-progress "))
	if !ok {
		return false
	}
	fields := strings.Fields(string(payload))
	if len(fields) != 3 {
		return false
	}
	switch fields[0] {
	case "download-ready", "downloading", "verifying", "installing", "cancelled":
	default:
		return false
	}
	completed, completedErr := strconv.Atoi(fields[1])
	total, totalErr := strconv.Atoi(fields[2])
	if completedErr != nil || totalErr != nil || completed < 0 || total < 0 {
		return false
	}
	if total > 0 {
		completed = min(completed, total)
	}
	o.progress(fields[0], completed, total)
	return true
}

func (s *Service) pauseWarp(ctx context.Context, stop bool, action func() error) error {
	s.mu.Lock()
	active := s.state.Source == "warp" && s.state.Enabled
	if active {
		s.draining = true
	}
	idle := s.warpIdle
	s.mu.Unlock()
	if active {
		defer s.resume()
	}
	if idle != nil {
		s.progress("draining", 0, 0)
		drainCtx, cancel := context.WithTimeout(ctx, proxyOperationTimeout)
		defer cancel()
		select {
		case <-idle:
		case <-drainCtx.Done():
			return fmt.Errorf("wait for WARP connections to finish: %w", drainCtx.Err())
		}
	}
	if err := action(); err != nil {
		if active && !errors.Is(err, errWarpDownloadCancelled) {
			s.mu.Lock()
			s.runtimeError = err.Error()
			s.mu.Unlock()
		}
		return err
	}
	if stop {
		s.mu.Lock()
		s.warp.LatencyMS = nil
		s.warpLogin = warpLogin{}
		s.mu.Unlock()
		if active {
			return s.stop()
		}
	} else if active {
		s.mu.Lock()
		address, _, err := s.warpAddressLocked(0)
		s.mu.Unlock()
		if err == nil {
			_, err = awaitWarp(ctx, address)
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err != nil {
			s.runtimeError = err.Error()
			return fmt.Errorf("WARP was updated, but the local proxy did not recover: %w", err)
		}
		s.runtimeError = ""
	}
	return nil
}

func awaitWarp(ctx context.Context, address string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for {
		delay, err := probeWarp(ctx, address)
		if err == nil {
			return delay, nil
		}
		select {
		case <-ctx.Done():
			return 0, err
		case <-time.After(time.Second):
		}
	}
}

func probeWarp(ctx context.Context, address string) (int, error) {
	proxy := &url.URL{Scheme: "http", Host: address}
	transport := &http.Transport{Proxy: http.ProxyURL(proxy)}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport, Timeout: probeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, warpTraceURL, nil)
	if err != nil {
		return 0, err
	}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("Cloudflare WARP probe via %s: %w", address, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("Cloudflare WARP probe via %s returned %s", address, resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if err != nil {
		return 0, fmt.Errorf("read Cloudflare WARP trace: %w", err)
	}
	for _, line := range strings.Split(string(body), "\n") {
		if line == "warp=on" || line == "warp=plus" {
			return int(time.Since(start).Milliseconds()), nil
		}
	}
	return 0, fmt.Errorf("Cloudflare did not confirm WARP traffic through %s", address)
}

func (s *Service) testWarp(ctx context.Context, requestedPort int, use bool) error {
	s.mu.Lock()
	address, port, err := s.warpAddressLocked(requestedPort)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	cli, err := findWarpCLI()
	if err != nil {
		return fmt.Errorf("install Cloudflare WARP before testing its local proxy: %w", err)
	}
	settings, err := readWarpSettings(ctx, cli)
	if err != nil {
		return err
	}
	if err := settings.requireLocalProxy(port); err != nil {
		return err
	}
	connected, err := readWarpConnected(ctx, cli)
	if err != nil {
		return err
	}
	if !connected {
		return errors.New("Cloudflare WARP Local Proxy is disconnected. Choose Connect local proxy before testing or using it")
	}
	delay, err := probeWarp(ctx, address)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if use {
		alreadyListening := s.listener != nil
		listenerPort, err := s.listenLocked()
		if err != nil {
			return err
		}
		next := s.state
		next.Source, next.WarpPort, next.Enabled, next.Port = "warp", port, true, listenerPort
		if err := s.saveLocked(next); err != nil {
			if !alreadyListening {
				_ = s.listener.Close()
				s.listener = nil
			}
			return err
		}
		s.swapLocked(warpTarget(address))
	}
	s.warp.LocalProxyPort, s.warp.LatencyMS = settings.port, &delay
	return nil
}

func warpTarget(address string) *coreProcess {
	return &coreProcess{address: address, stop: func() {}}
}

func (s *Service) watchWarp() {
	ticker := time.NewTicker(12 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			s.checkActiveWarp()
		}
	}
}

func (s *Service) checkActiveWarp() {
	s.mu.Lock()
	active := s.state.Source == "warp" && s.state.Enabled && s.listener != nil && !s.operationRunningLocked()
	address, port, err := s.warpAddressLocked(0)
	previous := s.core
	s.mu.Unlock()
	if !active || err != nil {
		return
	}
	_, err = probeWarp(s.ctx, address)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Source != "warp" || !s.state.Enabled || s.warpPortLocked() != port ||
		s.core != previous || s.operationRunningLocked() {
		return
	}
	if err != nil {
		s.runtimeError = err.Error()
		s.warp.LatencyMS = nil
	} else if s.core == nil {
		s.swapLocked(warpTarget(address))
	} else {
		s.runtimeError = ""
	}
}
