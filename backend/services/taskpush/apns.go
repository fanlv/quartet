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
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

type apnsConfig struct {
	TeamID      string `json:"teamId"`
	KeyID       string `json:"keyId"`
	BundleID    string `json:"bundleId"`
	Environment string `json:"environment"`
	KeyFile     string `json:"keyFile"`
}

type apnsClient struct {
	config     apnsConfig
	endpoint   string
	key        *ecdsa.PrivateKey
	http       *http.Client
	token      string
	tokenUntil time.Time
}

var appleIDPattern = regexp.MustCompile(`^[A-Z0-9]{10}$`)
var bundleIDPattern = regexp.MustCompile(`^[a-zA-Z0-9.-]+$`)

func loadAPNS() (*apnsClient, string, error) {
	file, err := typepath.TaskPushConfigFile()
	if err != nil {
		return nil, "", err
	}
	data, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, "", nil
	}
	if err != nil {
		return nil, "", err
	}
	var cfg apnsConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, "", fmt.Errorf("parse %s: %w", file, err)
	}
	if !appleIDPattern.MatchString(cfg.TeamID) || !appleIDPattern.MatchString(cfg.KeyID) || !bundleIDPattern.MatchString(cfg.BundleID) {
		return nil, "", fmt.Errorf("%s: set teamId, keyId and bundleId to the values from Apple Developer", file)
	}
	var endpoint string
	switch cfg.Environment {
	case "development":
		endpoint = "https://api.sandbox.push.apple.com"
	case "production":
		endpoint = "https://api.push.apple.com"
	default:
		return nil, "", fmt.Errorf("%s: environment must be development or production", file)
	}
	keyFile := cfg.KeyFile
	if keyFile == "" {
		keyFile = "AuthKey_" + cfg.KeyID + ".p8"
	}
	if !filepath.IsAbs(keyFile) {
		if filepath.Base(keyFile) != keyFile || keyFile == "." || keyFile == ".." {
			return nil, "", fmt.Errorf("%s: keyFile must be a filename or an absolute path", file)
		}
		secrets, err := typepath.QuartetSecretsDir()
		if err != nil {
			return nil, "", err
		}
		keyFile = filepath.Join(secrets, "apns", keyFile)
	}
	key, err := readAPNSKey(keyFile)
	if err != nil {
		return nil, keyFile, err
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
	}, keyFile, nil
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
	block, _ := pem.Decode(content)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("APNs key %s is not a PKCS#8 PEM private key", file)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse APNs key %s: %w", file, err)
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, fmt.Errorf("APNs key %s must use ECDSA P-256", file)
	}
	return key, nil
}

// Only the delivery worker calls bearer and send, so the cached JWT and its
// HTTP/2 connection are reused across devices.
func (c *apnsClient) bearer(now time.Time) (string, error) {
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

type apnsPayload struct {
	APS struct {
		Alert string `json:"alert"`
		Sound string `json:"sound"`
	} `json:"aps"`
	BindingID  string `json:"bindingId"`
	JobID      string `json:"jobId"`
	SessionID  string `json:"sessionId,omitempty"`
	GraphRunID string `json:"graphRunId,omitempty"`
}

func (c *apnsClient) send(ctx context.Context, event model.TaskPushEvent, device model.PushDevice, deliveryID string, now time.Time) (apnsResponse, error) {
	bearer, err := c.bearer(now)
	if err != nil {
		return apnsResponse{}, fmt.Errorf("sign APNs provider token: %w", err)
	}
	payload := apnsPayload{BindingID: device.ID, JobID: event.JobID, SessionID: event.SessionID, GraphRunID: event.GraphRunID}
	payload.APS.Alert = alertText(event.Outcome, device.Language)
	payload.APS.Sound = "default"
	body, err := json.Marshal(payload)
	if err != nil {
		return apnsResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint+"/3/device/"+device.DeviceToken, bytes.NewReader(body))
	if err != nil {
		return apnsResponse{}, fmt.Errorf("create APNs request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "bearer "+bearer)
	req.Header.Set("apns-topic", c.config.BundleID)
	req.Header.Set("apns-push-type", "alert")
	req.Header.Set("apns-priority", "5")
	req.Header.Set("apns-expiration", strconv.FormatInt(event.ExpiresAt().Unix(), 10))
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
