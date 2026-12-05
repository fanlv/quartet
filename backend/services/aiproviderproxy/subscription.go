package aiproviderproxy

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
	"gopkg.in/yaml.v3"
)

const maxSubscriptionSize = 2 << 20
const maxSubscriptionNodes = 1000
const maxSubscriptionQuotaHeaderSize = 4096
const maxSubscriptionExpiry = 253_402_300_799 // 9999-12-31T23:59:59Z

var reservedNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
}

func publicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.Zone() == "" && ip.IsGlobalUnicast() && !ip.IsPrivate() &&
		!slices.ContainsFunc(reservedNetworks, func(prefix netip.Prefix) bool { return prefix.Contains(ip) })
}

func subscriptionURL(value string) (*url.URL, error) {
	if len(value) > 8192 {
		return nil, errors.New("subscription URL exceeds 8192 bytes")
	}
	u, err := url.Parse(strings.TrimSpace(value))
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return nil, errors.New("subscription requires an HTTPS URL with no user info or fragment")
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicIP(ip) {
		return nil, errors.New("subscription URL must connect to a public IP address")
	}
	return u, nil
}

func downloadSubscription(ctx context.Context, source string) ([]byte, string, error) {
	u, err := subscriptionURL(source)
	if err != nil {
		return nil, "", err
	}
	dialer := net.Dialer{Timeout: 6 * time.Second, Control: func(_, addr string, _ syscall.RawConn) error {
		host, _, _ := net.SplitHostPort(addr)
		ip, err := netip.ParseAddr(host)
		if err != nil || !publicIP(ip) {
			return errors.New("subscription connection blocked: destination is not a public IP address")
		}
		return nil
	}}
	transport := &http.Transport{DialContext: dialer.DialContext, TLSHandshakeTimeout: 6 * time.Second}
	defer transport.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	address := u
	for range 4 {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
		if err != nil {
			return nil, "", errors.New("cannot create subscription request: invalid URL")
		}
		req.Header.Set("User-Agent", "Quartet/1 (compatible; clash.meta)")
		req.Header.Set("Accept", "application/yaml, text/plain, application/octet-stream, */*")
		resp, err := transport.RoundTrip(req)
		if err != nil {
			return nil, "", fmt.Errorf("download subscription: %w", err)
		}
		if resp.StatusCode == http.StatusOK {
			defer resp.Body.Close()
			data, err := readSubscription(resp.Body)
			var quotaHeader string
			if values := resp.Header.Values("Subscription-Userinfo"); len(values) == 1 {
				quotaHeader = values[0]
			}
			return data, quotaHeader, err
		}
		_ = resp.Body.Close()
		if !slices.Contains([]int{301, 302, 303, 307, 308}, resp.StatusCode) {
			return nil, "", fmt.Errorf("download subscription: HTTP %d %s", resp.StatusCode, http.StatusText(resp.StatusCode))
		}
		// Resolve redirects here so a malformed Location header is never
		// returned as part of an error (it may contain the subscription key).
		next, err := resp.Location()
		if err != nil || next.Scheme != "https" || next.User != nil || !strings.EqualFold(origin(next), origin(u)) {
			return nil, "", errors.New("subscription redirect blocked: only same-origin HTTPS redirects are allowed")
		}
		address = next
	}
	return nil, "", errors.New("subscription exceeded the redirect limit")
}

func readSubscription(body io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, maxSubscriptionSize+1))
	if err != nil {
		return nil, fmt.Errorf("read subscription response: %w", err)
	}
	if len(data) > maxSubscriptionSize {
		return nil, fmt.Errorf("subscription response exceeds %d bytes", maxSubscriptionSize)
	}
	return data, nil
}

func parseSubscriptionQuota(header string, at time.Time) *model.AIProviderProxySubscriptionQuota {
	if header == "" || len(header) > maxSubscriptionQuotaHeaderSize {
		return nil
	}
	values := make(map[string]*int64, 4)
	for field := range strings.SplitSeq(header, ";") {
		key, text, hasValue := strings.Cut(field, "=")
		key = strings.ToLower(strings.TrimSpace(key))
		switch key {
		case "upload", "download", "total", "expire":
		default:
			continue
		}
		if _, duplicate := values[key]; duplicate || !hasValue {
			return nil
		}
		text = strings.TrimSpace(text)
		if key == "expire" && text == "" {
			values[key] = nil
			continue
		}
		number, err := strconv.ParseUint(text, 10, 63)
		if err != nil || (key == "expire" && number > maxSubscriptionExpiry) {
			return nil
		}
		value := int64(number)
		values[key] = &value
	}
	upload, download, total := values["upload"], values["download"], values["total"]
	if upload == nil || download == nil || total == nil || *total == 0 || *upload > math.MaxInt64-*download {
		return nil
	}
	used := *upload + *download
	return &model.AIProviderProxySubscriptionQuota{
		RemainingBytes: max(0, *total-used),
		TotalBytes:     *total,
		ExpiresAt:      values["expire"],
		UpdatedAt:      at,
	}
}

func origin(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = "443"
	}
	return net.JoinHostPort(u.Hostname(), port)
}

func decodeProxyBase64(s string) ([]byte, error) {
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if data, err := enc.DecodeString(s); err == nil {
			return data, nil
		}
	}
	return nil, errors.New("invalid Base64 encoding")
}

func parseNodes(data []byte) ([]repository.AIProviderProxyNode, []string, error) {
	text := strings.TrimSpace(strings.TrimPrefix(string(data), "\ufeff"))
	if text == "" {
		return nil, nil, errors.New("subscription is empty")
	}
	if decoded, err := decodeProxyBase64(strings.Join(strings.Fields(text), "")); err == nil && strings.Contains(string(decoded), "://") {
		text = string(decoded)
	}
	links := make([]string, 0)
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") {
			links = append(links, line)
		}
	}
	var document struct {
		Proxies []yaml.Node `yaml:"proxies"`
	}
	linkList := len(links) > 0 && strings.Contains(strings.Fields(links[0])[0], "://")
	count := len(links)
	if !linkList {
		if err := yaml.Unmarshal([]byte(text), &document); err != nil {
			return nil, nil, errors.New("subscription is not valid Clash YAML or a node link list")
		}
		count = len(document.Proxies)
	}
	if count > maxSubscriptionNodes {
		return nil, nil, fmt.Errorf("subscription contains %d nodes, maximum is %d", count, maxSubscriptionNodes)
	}
	var nodes []repository.AIProviderProxyNode
	var issues []string
	revisions := make(map[string]bool)
	for index := range count {
		var raw map[string]any
		var err error
		if linkList {
			raw, err = nodeLink(links[index])
		} else if document.Proxies[index].Decode(&raw) != nil {
			err = errors.New("invalid YAML node")
		}
		var node repository.AIProviderProxyNode
		if err == nil {
			node, err = normalizeNode(raw)
		}
		if err == nil && revisions[node.Revision] {
			err = errors.New("duplicate node")
		}
		if err != nil {
			issues = append(issues, fmt.Sprintf("Node %d: %s", index+1, err))
			continue
		}
		revisions[node.Revision] = true
		nodes = append(nodes, node)
	}
	if len(nodes) == 0 {
		return nil, issues, fmt.Errorf("subscription has no importable nodes (%d entries)\n%s", count, strings.Join(issues, "\n"))
	}
	return nodes, issues, nil
}

var protocolFields = map[string]string{
	"anytls":    "password idle-session-check-interval idle-session-timeout min-idle-session",
	"vmess":     "uuid alterId cipher network ws-opts grpc-opts reality-opts packet-encoding global-padding authenticated-length",
	"vless":     "uuid flow network ws-opts grpc-opts reality-opts packet-encoding",
	"hysteria2": "password obfs obfs-password up down ports hop-interval",
	"trojan":    "password network ws-opts grpc-opts reality-opts",
	"ss":        "cipher password udp-over-tcp udp-over-tcp-version",
	"http":      "username password",
	"socks5":    "username password",
}

func stringField(raw map[string]any, key string) string {
	text, _ := raw[key].(string)
	return text
}

func intField(value any) int {
	switch number := value.(type) {
	case int:
		return number
	case float64:
		if number == float64(int(number)) {
			return int(number)
		}
	case string:
		n, _ := strconv.Atoi(number)
		return n
	}
	return 0
}

func normalizeNode(raw map[string]any) (repository.AIProviderProxyNode, error) {
	kind := strings.ToLower(stringField(raw, "type"))
	fields, supported := protocolFields[kind]
	if !supported {
		return repository.AIProviderProxyNode{}, errors.New("unsupported proxy protocol")
	}
	server := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(stringField(raw, "server")), "."))
	port := intField(raw["port"])
	if !validServer(server) || port < 1 || port > 65535 {
		return repository.AIProviderProxyNode{}, errors.New("invalid server address or port")
	}
	if v, present := raw["skip-cert-verify"]; present && v != false {
		return repository.AIProviderProxyNode{}, errors.New("node disables TLS certificate verification")
	}
	switch kind {
	case "vmess", "vless":
		if _, err := uuid.Parse(stringField(raw, "uuid")); err != nil {
			return repository.AIProviderProxyNode{}, fmt.Errorf("%s requires a valid UUID", kind)
		}
		if intField(raw["alterId"]) != 0 {
			return repository.AIProviderProxyNode{}, errors.New("legacy VMess alterId is unsupported")
		}
	case "http", "socks5":
	default:
		if stringField(raw, "password") == "" {
			return repository.AIProviderProxyNode{}, fmt.Errorf("%s requires a password", kind)
		}
	}
	network := stringField(raw, "network")
	if network != "" && !slices.Contains([]string{"tcp", "ws", "grpc"}, network) {
		return repository.AIProviderProxyNode{}, errors.New("unsupported node transport")
	}
	options := map[string]any{"type": kind, "server": server, "port": port}
	for _, key := range strings.Fields("udp tls sni servername fingerprint client-fingerprint alpn " + fields) {
		if value, exists := raw[key]; exists {
			if err := checkNodeOption(key, value); err != nil {
				return repository.AIProviderProxyNode{}, err
			}
			options[key] = value
		}
	}
	// Node names are display metadata. They never become Mihomo config keys.
	name := displayName(stringField(raw, "name"))
	if name == "" {
		name = kind + " · " + server
	}
	for _, key := range []string{"password", "uuid", "obfs-password"} {
		if value := stringField(options, key); value != "" && strings.Contains(name, value) {
			name = kind + " · " + server
			break
		}
	}
	encoded, err := json.Marshal(options)
	if err != nil {
		return repository.AIProviderProxyNode{}, errors.New("node contains invalid connection options")
	}
	digest := sha256.Sum256(encoded)
	return repository.AIProviderProxyNode{
		ID: uuid.NewString(), Name: name, Revision: hex.EncodeToString(digest[:]), Options: options,
	}, nil
}

func displayName(name string) string {
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name))
	if strings.Contains(name, "://") {
		return ""
	}
	runes := []rune(name)
	return string(runes[:min(160, len(runes))])
}

func validServer(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return publicIP(ip)
	}
	if len(host) > 253 || !strings.Contains(host, ".") {
		return false
	}
	for _, part := range strings.Split(host, ".") {
		if len(part) == 0 || len(part) > 63 || strings.HasPrefix(part, "-") || strings.HasSuffix(part, "-") {
			return false
		}
		for _, c := range part {
			if c != '-' && (c < 'a' || c > 'z') && (c < '0' || c > '9') {
				return false
			}
		}
	}
	return true
}

func checkNodeOption(key string, value any) error {
	invalid := fmt.Errorf("invalid %s option", key)
	switch key {
	case "ws-opts", "grpc-opts", "reality-opts":
		fields := map[string][]string{
			"ws-opts":      {"path", "headers", "max-early-data", "early-data-header-name"},
			"grpc-opts":    {"grpc-service-name"},
			"reality-opts": {"public-key", "short-id", "support-x25519mlkem768"},
		}
		options, ok := value.(map[string]any)
		if !ok {
			return invalid
		}
		for option, v := range options {
			if !slices.Contains(fields[key], option) {
				return invalid
			}
			if option == "headers" {
				headers, ok := v.(map[string]any)
				if !ok {
					return invalid
				}
				for name, v := range headers {
					host, ok := v.(string)
					if !strings.EqualFold(name, "Host") || !ok || host == "" || !nodeScalar(host) {
						return invalid
					}
				}
			} else if !nodeScalar(v) {
				return invalid
			}
		}
	case "alpn":
		items, ok := value.([]any)
		if !ok || len(items) > 12 {
			return invalid
		}
		for _, item := range items {
			name, ok := item.(string)
			if !ok || name == "" || len(name) > 255 || strings.ContainsAny(name, "\r\n\x00") {
				return invalid
			}
		}
	default:
		if !nodeScalar(value) {
			return invalid
		}
	}
	return nil
}

func nodeScalar(value any) bool {
	switch v := value.(type) {
	case string:
		return len(v) <= 4096 && !strings.ContainsAny(v, "\r\n\x00")
	case bool, int, float64:
		return true
	default:
		return false
	}
}

func nodeLink(line string) (map[string]any, error) {
	protocol, content, _ := strings.Cut(line, "://")
	if protocol == "vmess" {
		return vmessLink(content)
	}
	if protocol == "ss" && !strings.Contains(strings.SplitN(content, "#", 2)[0], "@") {
		encoded, fragment, _ := strings.Cut(content, "#")
		data, err := decodeProxyBase64(encoded)
		if err != nil {
			return nil, err
		}
		at := strings.LastIndexByte(string(data), '@')
		if at < 1 {
			return nil, errors.New("invalid Shadowsocks link")
		}
		method, password, _ := strings.Cut(string(data[:at]), ":")
		line = "ss://" + url.UserPassword(method, password).String() + "@" + string(data[at+1:]) + "#" + fragment
	}
	u, err := url.Parse(line)
	if err != nil || u.Hostname() == "" {
		return nil, errors.New("invalid node link")
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return nil, errors.New("invalid node link options")
	}
	if protocol == "hy2" {
		protocol = "hysteria2"
	}
	if protocol == "socks" {
		protocol = "socks5"
	}
	port := u.Port()
	if port == "" {
		switch protocol {
		case "anytls", "hysteria2", "trojan", "https":
			port = "443"
		case "http":
			port = "80"
		case "socks5":
			port = "1080"
		}
	}
	raw := map[string]any{"type": protocol, "server": u.Hostname(), "port": port, "name": u.Fragment}
	if u.User != nil {
		password, hasPassword := u.User.Password()
		switch protocol {
		case "http", "https", "socks5":
			raw["username"], raw["password"] = u.User.Username(), password
		case "vless":
			raw["uuid"] = u.User.Username()
		case "ss":
			method := u.User.Username()
			if !hasPassword {
				decoded, err := decodeProxyBase64(method)
				if err != nil {
					return nil, err
				}
				method, password, _ = strings.Cut(string(decoded), ":")
			}
			raw["cipher"], raw["password"] = method, password
		default:
			decoded, _ := url.PathUnescape(u.User.String())
			raw["password"] = decoded
		}
	}
	if protocol == "https" {
		raw["type"], raw["tls"] = "http", true
	}
	for _, key := range []string{"insecure", "allowInsecure", "skip-cert-verify"} {
		value := strings.ToLower(q.Get(key))
		if value != "" && value != "0" && value != "false" {
			return nil, errors.New("node disables TLS certificate verification")
		}
	}
	if q.Get("plugin") != "" {
		return nil, errors.New("Shadowsocks plugins are unsupported")
	}
	if q.Get("security") == "tls" {
		raw["tls"] = true
	}
	copyOptions := map[string]string{
		"flow": "flow", "type": "network", "obfs": "obfs", "obfs-password": "obfs-password",
		"up": "up", "down": "down", "fp": "client-fingerprint", "client-fingerprint": "client-fingerprint",
		"pinSHA256": "fingerprint", "fingerprint": "fingerprint",
	}
	for from, to := range copyOptions {
		if value := q.Get(from); value != "" {
			raw[to] = value
		}
	}
	if name := q.Get("sni"); name != "" {
		if protocol == "vless" {
			raw["servername"] = name
		} else {
			raw["sni"] = name
		}
	}
	if value := q.Get("alpn"); value != "" {
		items := strings.Split(value, ",")
		alpn := make([]any, len(items))
		for i, item := range items {
			alpn[i] = strings.TrimSpace(item)
		}
		raw["alpn"] = alpn
	}
	if q.Get("security") == "reality" {
		raw["tls"] = true
		raw["reality-opts"] = map[string]any{"public-key": q.Get("pbk"), "short-id": q.Get("sid")}
	}
	addTransport(raw, q.Get("path"), q.Get("host"), q.Get("serviceName"))
	return raw, nil
}

func vmessLink(value string) (map[string]any, error) {
	data, err := decodeProxyBase64(value)
	if err != nil {
		return nil, err
	}
	var source map[string]any
	if json.Unmarshal(data, &source) != nil {
		return nil, errors.New("invalid VMess node JSON")
	}
	if intField(source["aid"]) != 0 || (stringField(source, "type") != "" && stringField(source, "type") != "none") {
		return nil, errors.New("unsupported legacy VMess authentication or transport")
	}
	if source["allowInsecure"] == true || source["allowInsecure"] == "1" {
		return nil, errors.New("node disables TLS certificate verification")
	}
	raw := map[string]any{
		"type": "vmess", "name": stringField(source, "ps"), "server": stringField(source, "add"),
		"port": source["port"], "uuid": source["id"], "cipher": stringField(source, "scy"),
		"network": stringField(source, "net"), "tls": stringField(source, "tls") == "tls",
		"servername": stringField(source, "sni"), "client-fingerprint": stringField(source, "fp"),
	}
	if raw["cipher"] == "" {
		raw["cipher"] = "auto"
	}
	addTransport(raw, stringField(source, "path"), stringField(source, "host"), stringField(source, "path"))
	return raw, nil
}

func addTransport(raw map[string]any, path, host, service string) {
	switch raw["network"] {
	case "ws":
		options := map[string]any{"path": path}
		if host != "" {
			options["headers"] = map[string]any{"Host": host}
		}
		raw["ws-opts"] = options
	case "grpc":
		raw["grpc-opts"] = map[string]any{"grpc-service-name": service}
	}
}

func replaceNodes(old, next []repository.AIProviderProxyNode) model.AIProviderProxyChanges {
	var changes model.AIProviderProxyChanges
	previous := make(map[string]repository.AIProviderProxyNode, len(old))
	for _, node := range old {
		previous[node.Revision] = node
	}
	for i, node := range next {
		if prior, exists := previous[node.Revision]; exists {
			next[i].ID, next[i].Test = prior.ID, prior.Test
			delete(previous, node.Revision)
			if next[i].Name != prior.Name {
				changes.Updated++
			}
		}
	}
	for i, node := range next {
		if slices.ContainsFunc(old, func(prior repository.AIProviderProxyNode) bool { return prior.ID == node.ID }) {
			continue
		}
		matches := make([]repository.AIProviderProxyNode, 0, 1)
		for _, prior := range previous {
			if prior.Name == node.Name && prior.Options["type"] == node.Options["type"] &&
				prior.Options["server"] == node.Options["server"] && intField(prior.Options["port"]) == intField(node.Options["port"]) {
				matches = append(matches, prior)
			}
		}
		if len(matches) == 1 {
			next[i].ID = matches[0].ID
			delete(previous, matches[0].Revision)
			changes.Updated++
		} else {
			changes.Added++
		}
	}
	changes.Removed = len(previous)
	return changes
}
