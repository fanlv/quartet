package aiproviderproxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/google/uuid"
)

const (
	preferredPort = 17890
	probeURL      = "https://www.gstatic.com/generate_204"
	probeTimeout  = 6 * time.Second
)

type coreProcess struct {
	stop      context.CancelFunc
	done      chan struct{}
	address   string
	exitError error

	// These two fields are owned by the Service mutex.
	connections int
	retired     bool
}

func bindLoopback(port int) (net.Listener, error) {
	return net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
}

func startCore(ctx, lifetime context.Context, root, binary string, node *repository.AIProviderProxyNode) (*coreProcess, error) {
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, fmt.Errorf("create core runtime directory: %w", err)
	}
	dir, err := os.MkdirTemp(root, "mihomo-")
	if err != nil {
		return nil, fmt.Errorf("create private core working directory: %w", err)
	}
	handedOff := false
	defer func() {
		if !handedOff {
			_ = os.RemoveAll(dir)
		}
	}()

	dataListener, err := bindLoopback(0)
	if err != nil {
		return nil, fmt.Errorf("allocate core proxy port: %w", err)
	}
	defer dataListener.Close()
	controller, err := bindLoopback(0)
	if err != nil {
		return nil, fmt.Errorf("allocate core control port: %w", err)
	}
	defer controller.Close()
	address, controlAddress := dataListener.Addr().String(), controller.Addr().String()
	secret := uuid.NewString()
	var proxies []map[string]any
	policy := "REJECT"
	if node != nil {
		options, err := localizeOutbound(ctx, node.Options)
		if err != nil {
			return nil, err
		}
		policy = "quartet-node"
		options["name"] = policy
		proxies = append(proxies, options)
	}
	config := map[string]any{
		"log-level": "silent", "mode": "rule", "allow-lan": false,
		"external-controller": controlAddress, "secret": secret,
		"listeners": []map[string]any{{
			"name": "quartet-http", "type": "http", "listen": "127.0.0.1",
			"port": dataListener.Addr().(*net.TCPAddr).Port,
		}},
		"rules": []string{"MATCH," + policy},
	}
	if len(proxies) > 0 {
		config["proxies"] = proxies
	}
	content, err := json.Marshal(config) // JSON is a YAML subset accepted by Mihomo.
	if err != nil {
		return nil, errors.New("serialize core configuration: invalid node options")
	}
	configFile := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(configFile, content, 0600); err != nil {
		return nil, fmt.Errorf("write core configuration: %w", err)
	}

	processCtx, cancel := context.WithCancel(lifetime)
	cmd := executil.CommandContext(processCtx, binary, "-d", dir, "-f", configFile)
	// Configuration contains every setting the core needs. Keep host-level
	// CLASH overrides and other inherited credentials out of the child.
	cmd.Env = []string{"TMPDIR=" + dir, "PATH=/usr/bin:/bin"}
	executil.ConfigureProcessTreeCancellation(cmd)
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	_ = dataListener.Close()
	_ = controller.Close()
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("start Mihomo: %w", err)
	}
	core := &coreProcess{stop: cancel, done: make(chan struct{}), address: address}
	handedOff = true
	go func() {
		core.exitError = cmd.Wait()
		_ = os.RemoveAll(dir)
		close(core.done)
	}()
	if err := awaitCore(ctx, core, controlAddress, secret); err != nil {
		core.close()
		return nil, err
	}
	if err := os.Remove(configFile); err != nil {
		core.close()
		return nil, fmt.Errorf("remove loaded core configuration: %w", err)
	}
	return core, nil
}

func (c *coreProcess) close() {
	c.stop()
	<-c.done
}

func awaitCore(ctx context.Context, core *coreProcess, address, secret string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	transport := &http.Transport{}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 400 * time.Millisecond}
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-core.done:
			return fmt.Errorf("Mihomo exited during startup: %v", core.exitError)
		case <-ctx.Done():
			return fmt.Errorf("Mihomo did not start proxy listener %s: %w", core.address, ctx.Err())
		case <-tick.C:
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address+"/version", nil)
			if err != nil {
				return err
			}
			req.Header.Set("Authorization", "Bearer "+secret)
			resp, err := client.Do(req)
			if err != nil {
				continue
			}
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				conn, err := (&net.Dialer{Timeout: 200 * time.Millisecond}).DialContext(ctx, "tcp4", core.address)
				if err == nil {
					_ = conn.Close()
					return nil
				}
			}
		}
	}
}

func localizeOutbound(ctx context.Context, configured map[string]any) (map[string]any, error) {
	options := maps.Clone(configured)
	host := stringField(options, "server")
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, fmt.Errorf("resolve node address: %w", err)
	}
	for _, ip := range ips {
		if !publicIP(ip) {
			return nil, errors.New("node resolves to an address outside the public Internet")
		}
	}
	if len(ips) == 0 {
		return nil, errors.New("node has no resolved public address")
	}
	// Pin the validated IP so the external process cannot re-resolve an
	// untrusted hostname to a different address. Preserve the original TLS
	// and WebSocket identities when no explicit identity was provided.
	ip := ips[0]
	for _, candidate := range ips {
		if candidate.Unmap().Is4() {
			ip = candidate
			break
		}
	}
	options["server"] = ip.Unmap().String()
	switch options["type"] {
	case "vmess", "vless":
		if stringField(options, "servername") == "" {
			options["servername"] = host
		}
	case "anytls", "trojan", "hysteria2", "http", "socks5":
		if stringField(options, "sni") == "" {
			options["sni"] = host
		}
	}
	if options["network"] == "ws" {
		ws, _ := options["ws-opts"].(map[string]any)
		ws = maps.Clone(ws)
		if ws == nil {
			ws = make(map[string]any)
		}
		if ws["headers"] == nil {
			ws["headers"] = map[string]any{"Host": host}
		}
		options["ws-opts"] = ws
	}
	return options, nil
}

func probeCore(ctx context.Context, core *coreProcess) (int, error) {
	address := &url.URL{Scheme: "http", Host: core.address}
	transport := &http.Transport{
		Proxy: http.ProxyURL(address), TLSHandshakeTimeout: probeTimeout,
		ResponseHeaderTimeout: probeTimeout,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport, Timeout: probeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, probeURL, nil)
	if err != nil {
		return 0, err
	}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("node HTTPS probe failed: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return 0, fmt.Errorf("node HTTPS probe returned HTTP %d, expected 204", resp.StatusCode)
	}
	return int(time.Since(start).Milliseconds()), nil
}

func bridgeTCP(client net.Conn, address string) {
	upstream, err := net.DialTimeout("tcp4", address, 3*time.Second)
	if err != nil {
		writeUnavailable(client)
		return
	}
	defer upstream.Close()
	var pump sync.WaitGroup
	pump.Go(func() {
		_, _ = io.Copy(upstream, client)
		_ = upstream.(*net.TCPConn).CloseWrite()
	})
	_, _ = io.Copy(client, upstream)
	_ = client.Close()
	pump.Wait()
}

func writeUnavailable(client net.Conn) {
	_ = client.SetWriteDeadline(time.Now().Add(time.Second))
	_, _ = io.WriteString(client, "HTTP/1.1 503 Quartet proxy unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
}
