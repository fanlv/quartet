package taskpush

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/fanlv/quartet/backend/pkg/strutil"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
)

type apnsClient struct {
	config     model.APNSKeyMetadata
	endpoint   string
	key        *ecdsa.PrivateKey
	http       *http.Client
	tokenMu    sync.Mutex
	token      string
	tokenUntil time.Time
}

var appleIDPattern = regexp.MustCompile(`^[A-Z0-9]{10}$`)
var bundleIDPattern = regexp.MustCompile(`^[a-zA-Z0-9.-]+$`)

func validateAPNSMetadata(cfg model.APNSKeyMetadata) error {
	if !appleIDPattern.MatchString(cfg.TeamID) || !appleIDPattern.MatchString(cfg.KeyID) || !bundleIDPattern.MatchString(cfg.BundleID) {
		return fmt.Errorf("set teamId, keyId and bundleId to the values from Apple Developer")
	}
	if cfg.Environment != "development" && cfg.Environment != "production" {
		return fmt.Errorf("environment must be development or production")
	}
	return nil
}

func newAPNSClient(cfg model.APNSKeyMetadata, keyFile string) (*apnsClient, error) {
	if err := validateAPNSMetadata(cfg); err != nil {
		return nil, err
	}
	endpoint := "https://api.push.apple.com"
	if cfg.Environment == "development" {
		endpoint = "https://api.sandbox.push.apple.com"
	}
	key, err := readAPNSKey(keyFile)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ForceAttemptHTTP2 = true
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	return &apnsClient{
		config: cfg, endpoint: endpoint, key: key,
		http: &http.Client{
			Transport: transport, Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

func readAPNSKey(file string) (*ecdsa.PrivateKey, error) {
	info, err := os.Stat(file)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("APNs key %s must be a regular file", file)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("APNs key %s has permissions %04o; set file permissions to 0600", file, info.Mode().Perm())
	}
	content, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	key, err := parseAPNSKey(content)
	if err != nil {
		return nil, fmt.Errorf("APNs key %s: %w", file, err)
	}
	return key, nil
}

func parseAPNSKey(content []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(content)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("expected a PKCS#8 PEM private key")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse PKCS#8 private key: %w", err)
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, fmt.Errorf("APNs private key must use ECDSA P-256")
	}
	return key, nil
}

func (c *apnsClient) bearer(now time.Time) (string, error) {
	c.tokenMu.Lock()
	defer c.tokenMu.Unlock()
	if now.Before(c.tokenUntil) {
		return c.token, nil
	}
	encode := base64.RawURLEncoding.EncodeToString
	header, _ := json.Marshal(map[string]string{"alg": "ES256", "kid": c.config.KeyID})
	claims, _ := json.Marshal(struct {
		Issuer string `json:"iss"`
		Issued int64  `json:"iat"`
	}{c.config.TeamID, now.Unix()})
	unsigned := encode(header) + "." + encode(claims)
	digest := sha256.Sum256([]byte(unsigned))
	r, s, err := ecdsa.Sign(rand.Reader, c.key, digest[:])
	if err != nil {
		return "", err
	}
	var signature [64]byte
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	c.token = unsigned + "." + encode(signature[:])
	c.tokenUntil = now.Add(50 * time.Minute)
	return c.token, nil
}

type apnsResponse struct {
	Status    int    `json:"-"`
	ID        string `json:"-"`
	Reason    string `json:"reason"`
	Timestamp int64  `json:"timestamp"`
}

type apnsAlert struct {
	Title string `json:"title,omitempty"`
	Body  string `json:"body"`
}

type apnsPayload struct {
	APS struct {
		Alert apnsAlert `json:"alert"`
		Sound string    `json:"sound"`
	} `json:"aps"`
	BindingID  string `json:"bindingId,omitempty"`
	JobID      string `json:"jobId,omitempty"`
	SessionID  string `json:"sessionId,omitempty"`
	GraphRunID string `json:"graphRunId,omitempty"`
	MessageID  string `json:"messageId,omitempty"`
	Test       bool   `json:"quartetPushTest,omitempty"`
}

const maxAPNSPayloadBytes = 4096

func taskPayload(event model.TaskPushEvent, jobTitle string, device model.PushDevice) apnsPayload {
	payload := apnsPayload{BindingID: device.ID, JobID: event.JobID, SessionID: event.SessionID, GraphRunID: event.GraphRunID}
	payload.APS.Alert = apnsAlert{
		Title: taskAlertTitle(jobTitle, device.Language),
		Body:  alertText(event.Outcome, device.Language),
	}
	payload.APS.Sound = "default"
	return payload
}

func messagePayload(bindingID, id string, alert apnsAlert) apnsPayload {
	payload := apnsPayload{BindingID: bindingID, MessageID: id}
	payload.APS.Alert = alert
	payload.APS.Sound = "default"
	return payload
}

func messageAlert(id, title, content string) apnsAlert {
	// Reserve the title key and the real UUID width for the delivery binding.
	// Titles use at most a quarter of the text budget so the body stays useful.
	base, _ := json.Marshal(messagePayload(uuid.Nil.String(), id, apnsAlert{Title: " "}))
	budget := maxAPNSPayloadBytes - len(base) + 1
	content = strings.TrimSpace(content)
	if title == "" {
		title, _, _ = strings.Cut(content, "\n")
		title = strings.TrimSpace(title)
	}
	title, used := fitAlertText(title, budget/4)
	body, _ := fitAlertText(content, budget-used)
	return apnsAlert{Title: title, Body: body}
}

// fitAlertText counts JSON-encoded bytes, including escapes, and truncates
// only at a Unicode rune boundary. It only encodes a payload-sized prefix.
func fitAlertText(value string, budget int) (string, int) {
	encodedLen := func(text string) int {
		raw, _ := json.Marshal(text)
		return len(raw) - 2
	}
	limit := min(len(value), budget)
	for limit > 0 && limit < len(value) && !utf8.RuneStart(value[limit]) {
		limit--
	}
	if limit == len(value) {
		if size := encodedLen(value); size <= budget {
			return value, size
		}
	}
	const ellipsis = "…"
	if budget < len(ellipsis) {
		return "", 0
	}
	runes := []rune(value[:limit])
	firstTooLong := sort.Search(len(runes)+1, func(i int) bool {
		return encodedLen(string(runes[:i])+ellipsis) > budget
	})
	text := string(runes[:firstTooLong-1]) + ellipsis
	return text, encodedLen(text)
}

func (c *apnsClient) sendTest(ctx context.Context, device model.PushDevice, deliveryID string) (apnsResponse, error) {
	payload := apnsPayload{Test: true}
	payload.APS.Alert.Body = "Sophia push notification test"
	if strings.HasPrefix(device.Language, "zh") {
		payload.APS.Alert.Body = "Sophia 推送测试"
	}
	payload.APS.Sound = "default"
	return c.send(ctx, device, deliveryID, 0, payload)
}

func (c *apnsClient) send(ctx context.Context, device model.PushDevice, deliveryID string, expires int64, payload apnsPayload) (apnsResponse, error) {
	bearer, err := c.bearer(time.Now())
	if err != nil {
		return apnsResponse{}, fmt.Errorf("sign APNs provider token: %w", err)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return apnsResponse{}, err
	}
	if len(body) > maxAPNSPayloadBytes {
		return apnsResponse{}, fmt.Errorf("APNs payload is %d bytes, maximum %d", len(body), maxAPNSPayloadBytes)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint+"/3/device/"+device.DeviceToken, bytes.NewReader(body))
	if err != nil {
		return apnsResponse{}, fmt.Errorf("create APNs request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "bearer "+bearer)
	req.Header.Set("apns-topic", c.config.BundleID)
	req.Header.Set("apns-push-type", "alert")
	priority := "5"
	if payload.Test || payload.MessageID != "" {
		priority = "10"
	}
	req.Header.Set("apns-priority", priority)
	req.Header.Set("apns-expiration", strconv.FormatInt(expires, 10))
	req.Header.Set("apns-id", deliveryID)
	req.Header.Set("apns-collapse-id", deliveryID)
	resp, err := c.http.Do(req)
	if err != nil {
		var requestError *url.Error
		if errors.As(err, &requestError) {
			err = requestError.Err // The URL of the outer error contains the device token.
		}
		return apnsResponse{}, fmt.Errorf("send APNs request: %w", err)
	}
	defer resp.Body.Close()
	result := apnsResponse{Status: resp.StatusCode, ID: resp.Header.Get("apns-id")}
	if resp.StatusCode != http.StatusOK {
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err != nil {
			return result, fmt.Errorf("read APNs HTTP %d response: %w", resp.StatusCode, err)
		}
		if err := json.Unmarshal(raw, &result); err != nil || result.Reason == "" {
			result.Reason = strings.TrimSpace(string(raw))
		}
		result.Reason = strings.ReplaceAll(result.Reason, device.DeviceToken, "[device token]")
	}
	return result, nil
}

func taskAlertTitle(title, language string) string {
	if title = strings.TrimSpace(title); title != "" {
		// Bound the title so JSON escaping still leaves room in APNs' 4 KB payload.
		return strutil.TruncateRunesWithEllipsis(title, 200)
	}
	if strings.HasPrefix(language, "zh") {
		return "未命名 Job"
	}
	return "Untitled Job"
}

func alertText(outcome, language string) string {
	if strings.HasPrefix(language, "zh") {
		switch outcome {
		case "completed":
			return "任务已完成"
		case "failed":
			return "任务执行失败"
		case "stopped":
			return "任务已停止"
		case "timedOut":
			return "任务执行超时"
		}
		return "任务已结束"
	}
	switch outcome {
	case "completed":
		return "Task completed"
	case "failed":
		return "Task failed"
	case "stopped":
		return "Task stopped"
	case "timedOut":
		return "Task timed out"
	}
	return "Task finished"
}
