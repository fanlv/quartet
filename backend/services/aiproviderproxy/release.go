package aiproviderproxy

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/pkg/executil"
)

const (
	mihomoRepository   = "https://github.com/MetaCubeX/mihomo"
	mihomoReleaseAPI   = "https://api.github.com/repos/MetaCubeX/mihomo/releases/latest"
	minimumVersion     = "v1.19.34"
	maxArchiveSize     = 80 << 20
	maxBinarySize      = 160 << 20
	archiveIdleTimeout = time.Minute
)

var errArchiveStalled = fmt.Errorf("no Mihomo archive download progress for %s: %w", archiveIdleTimeout, context.DeadlineExceeded)

// Known compatible release. A first installation works even when GitHub's
// anonymous metadata API is rate limited. Updates use official asset digests.
var initialDigests = map[string]string{
	"darwin-arm64": "1a7a20eca63fbbaec90137717465bfde488d0db2a3a79b8fadebf9b2545b6e4c",
	"darwin-amd64": "089b033be801ff365b6558851115238b443b237433aa0841bc3fa41ad75a3927",
	"linux-arm64":  "daaf78a6240a282cdfd75bcbf98fe321f6bd52765cc29e79f344191198f0b50f",
	"linux-amd64":  "223fab877e5795ce780ba39902e5f0b1113c1256ae244a7160f1165e017e9ccc",
}

type coreRelease struct {
	version string
	name    string
	digest  string
}

func assetNames(version string) []string {
	platform := runtime.GOOS + "-" + runtime.GOARCH
	prefix := "mihomo-" + platform
	names := []string{prefix + "-" + version + ".gz"}
	if runtime.GOARCH == "amd64" {
		names = append([]string{prefix + "-v1-" + version + ".gz"}, names...)
	}
	return names
}

func initialRelease() (coreRelease, error) {
	digest := initialDigests[runtime.GOOS+"-"+runtime.GOARCH]
	if digest == "" {
		return coreRelease{}, fmt.Errorf("Mihomo installation is unavailable on %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	names := assetNames(minimumVersion)
	return coreRelease{version: minimumVersion, name: names[len(names)-1], digest: digest}, nil
}

func versionPatch(version string) int {
	patch, ok := strings.CutPrefix(version, "v1.19.")
	if !ok {
		return -1
	}
	n, err := strconv.Atoi(patch)
	if err != nil || n < 0 || strconv.Itoa(n) != patch {
		return -1
	}
	return n
}

func releaseHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, CheckRedirect: func(req *http.Request, previous []*http.Request) error {
		if req.URL.Scheme != "https" || req.URL.User != nil || len(previous) >= 5 {
			return errors.New("invalid official release redirect")
		}
		switch req.URL.Host {
		case "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com", "api.github.com":
			return nil
		default:
			return errors.New("official release redirect points to an unexpected host")
		}
	}}
}

func directReleaseHTTPClient(timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	client := releaseHTTPClient(timeout)
	client.Transport = transport
	return client
}

func requestRelease(ctx context.Context, client *http.Client, address string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "Quartet")
	req.Header.Set("Cache-Control", "no-cache")
	resp, err := client.Do(req)
	if err != nil {
		var requestError *url.Error
		if errors.As(err, &requestError) {
			err = requestError.Err
		}
		return nil, fmt.Errorf("request Mihomo official release: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		if resp.Header.Get("X-RateLimit-Remaining") == "0" {
			return nil, fmt.Errorf("Mihomo release request: HTTP %d, GitHub API rate limit exceeded", resp.StatusCode)
		}
		return nil, fmt.Errorf("Mihomo release request: HTTP %d %s", resp.StatusCode, http.StatusText(resp.StatusCode))
	}
	return resp, nil
}

func latestRelease(ctx context.Context) (coreRelease, error) {
	if _, err := initialRelease(); err != nil {
		return coreRelease{}, err
	}
	// Prefer the direct connection for public metadata. Shared proxies can
	// exhaust GitHub's anonymous API quota even when the host can reach GitHub.
	direct := directReleaseHTTPClient(8 * time.Second)
	defer direct.CloseIdleConnections()
	resp, err := requestRelease(ctx, direct, mihomoReleaseAPI)
	if err != nil {
		fallback, fallbackErr := requestRelease(ctx, releaseHTTPClient(12*time.Second), mihomoReleaseAPI)
		if fallbackErr != nil {
			return coreRelease{}, errors.Join(err, fallbackErr)
		}
		resp = fallback
	}
	defer resp.Body.Close()
	var metadata struct {
		Tag        string `json:"tag_name"`
		Draft      bool   `json:"draft"`
		Prerelease bool   `json:"prerelease"`
		Assets     []struct {
			Name   string `json:"name"`
			Digest string `json:"digest"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&metadata); err != nil {
		return coreRelease{}, fmt.Errorf("decode Mihomo release metadata: %w", err)
	}
	if metadata.Draft || metadata.Prerelease || versionPatch(metadata.Tag) < versionPatch(minimumVersion) {
		return coreRelease{}, errors.New("latest Mihomo release is outside the supported stable v1.19 series")
	}
	for _, name := range assetNames(metadata.Tag) {
		for _, asset := range metadata.Assets {
			digest := strings.TrimPrefix(asset.Digest, "sha256:")
			if asset.Name != name || len(digest) != 64 || digest == asset.Digest {
				continue
			}
			if _, err := hex.DecodeString(digest); err == nil {
				return coreRelease{version: metadata.Tag, name: name, digest: strings.ToLower(digest)}, nil
			}
		}
	}
	return coreRelease{}, fmt.Errorf("Mihomo %s has no compatible archive with a SHA-256 digest", metadata.Tag)
}

func downloadArchive(ctx context.Context, archive *os.File, asset coreRelease) error {
	// The install operation's context bounds the total time. A slow transfer
	// can continue as long as the archive is still making progress.
	retryable, err := downloadArchiveAttempt(ctx, releaseHTTPClient(0), archive, asset)
	if !retryable || ctx.Err() != nil {
		return err
	}
	if truncateErr := archive.Truncate(0); truncateErr != nil {
		return errors.Join(err, fmt.Errorf("reset Mihomo archive for retry: %w", truncateErr))
	}
	if _, seekErr := archive.Seek(0, io.SeekStart); seekErr != nil {
		return errors.Join(err, fmt.Errorf("rewind Mihomo archive for retry: %w", seekErr))
	}
	direct := directReleaseHTTPClient(0)
	defer direct.CloseIdleConnections()
	if _, retryErr := downloadArchiveAttempt(ctx, direct, archive, asset); retryErr != nil {
		return errors.Join(err, fmt.Errorf("retry Mihomo archive download via direct connection: %w", retryErr))
	}
	return nil
}

func downloadArchiveAttempt(ctx context.Context, client *http.Client, archive *os.File, asset coreRelease) (retryable bool, err error) {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := time.AfterFunc(archiveIdleTimeout, func() { cancel(errArchiveStalled) })
	defer func() {
		timer.Stop()
		if err != nil && context.Cause(ctx) == errArchiveStalled && !errors.Is(err, errArchiveStalled) {
			err = errors.Join(err, errArchiveStalled)
		}
	}()
	resp, err := requestRelease(ctx, client, mihomoRepository+"/releases/download/"+asset.version+"/"+asset.name)
	if err != nil {
		var networkErr net.Error
		retryable = context.Cause(ctx) == errArchiveStalled || errors.As(err, &networkErr) ||
			errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
		return retryable, err
	}
	defer resp.Body.Close()
	body := archiveProgressReader{Reader: resp.Body, timer: timer}
	body.resetTimeout()
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(archive, hash), io.LimitReader(body, maxArchiveSize+1))
	if err != nil {
		var fileErr *os.PathError
		if errors.As(err, &fileErr) || errors.Is(err, io.ErrShortWrite) {
			return false, fmt.Errorf("write Mihomo archive: %w", err)
		}
		return true, fmt.Errorf("download Mihomo archive: %w", err)
	}
	if n > maxArchiveSize || hex.EncodeToString(hash.Sum(nil)) != asset.digest {
		return false, fmt.Errorf("Mihomo %s archive failed SHA-256 verification", asset.version)
	}
	return false, nil
}

type archiveProgressReader struct {
	io.Reader
	timer *time.Timer
}

func (r archiveProgressReader) resetTimeout() {
	// Once the timer expires, its callback cancels the request.
	if r.timer.Stop() {
		r.timer.Reset(archiveIdleTimeout)
	}
}

func (r archiveProgressReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		r.resetTimeout()
	}
	return n, err
}

func installBinary(ctx context.Context, root string, asset coreRelease) (string, error) {
	if err := os.MkdirAll(root, 0700); err != nil {
		return "", fmt.Errorf("create Mihomo installation directory: %w", err)
	}
	staging, err := os.MkdirTemp(root, ".install-")
	if err != nil {
		return "", fmt.Errorf("stage Mihomo installation: %w", err)
	}
	defer os.RemoveAll(staging)
	archive, err := os.OpenFile(filepath.Join(staging, "mihomo.gz"), os.O_CREATE|os.O_RDWR|os.O_EXCL, 0600)
	if err != nil {
		return "", fmt.Errorf("stage Mihomo archive: %w", err)
	}
	defer archive.Close()
	if err := downloadArchive(ctx, archive, asset); err != nil {
		return "", err
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	target := filepath.Join(staging, "mihomo")
	if err := unpackBinary(archive, target); err != nil {
		return "", err
	}
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := executil.CommandContext(checkCtx, target, "-v")
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	output, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("run Mihomo version check: %w", err)
	}
	fields := strings.Fields(string(output))
	if len(fields) < 5 || fields[0] != "Mihomo" || fields[2] != asset.version || fields[3] != runtime.GOOS || fields[4] != runtime.GOARCH {
		return "", fmt.Errorf("Mihomo executable version or platform did not match %s for %s/%s", asset.version, runtime.GOOS, runtime.GOARCH)
	}
	destination := filepath.Join(root, asset.version)
	if err := os.MkdirAll(destination, 0700); err != nil {
		return "", fmt.Errorf("create Mihomo version directory: %w", err)
	}
	binary := filepath.Join(destination, "mihomo")
	if err := os.Rename(target, binary); err != nil {
		return "", fmt.Errorf("activate verified Mihomo binary: %w", err)
	}
	return binary, nil
}

func unpackBinary(archive io.Reader, path string) error {
	reader, err := gzip.NewReader(archive)
	if err != nil {
		return fmt.Errorf("open Mihomo gzip archive: %w", err)
	}
	defer reader.Close()
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0700)
	if err != nil {
		return fmt.Errorf("create Mihomo executable: %w", err)
	}
	n, err := io.Copy(file, io.LimitReader(reader, maxBinarySize+1))
	err = errors.Join(err, file.Sync(), file.Close())
	if err != nil {
		return fmt.Errorf("unpack Mihomo archive: %w", err)
	}
	if n == 0 || n > maxBinarySize {
		return errors.New("Mihomo executable size is invalid")
	}
	return nil
}
