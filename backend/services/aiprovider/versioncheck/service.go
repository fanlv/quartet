// Package versioncheck compares the components found on the Sophia host with
// the releases available for their installation channels.
package versioncheck

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fanlv/sophia/backend/pkg/executil"
	"github.com/fanlv/sophia/backend/pkg/httputil"
	"github.com/fanlv/sophia/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/sophia/backend/services/aiprovider/install"
	"github.com/fanlv/sophia/backend/types/model"
	"golang.org/x/sync/errgroup"
)

const (
	cacheTTL          = 5 * time.Minute
	npmCommandTimeout = 12 * time.Second
	inventoryTimeout  = 35 * time.Second
	binaryTimeout     = 10 * time.Second
	checkConcurrency  = 4
)

var versionPattern = regexp.MustCompile(`\bv?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\b`)

type Service struct {
	catalog *catalog.Service
	env     func(string) map[string]string

	mu        sync.Mutex
	cached    []model.AIProviderVersionInfo
	checkedAt time.Time
}

func NewService(aiProviderCatalog *catalog.Service, env func(string) map[string]string) *Service {
	return &Service{catalog: aiProviderCatalog, env: env}
}

// Invalidate drops the process-local result after a lifecycle operation.
func (s *Service) Invalidate() {
	s.mu.Lock()
	s.cached = nil
	s.checkedAt = time.Time{}
	s.mu.Unlock()
}

// Concurrent readers share checks that completed while they waited for the mutex.
func (s *Service) Check(ctx context.Context, force bool) ([]model.AIProviderVersionInfo, int64, error) {
	requestedAt := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if s.checkedAt.After(requestedAt) || (!force && time.Since(s.checkedAt) < cacheTTL) {
		return cloneInfos(s.cached), s.checkedAt.UnixMilli(), nil
	}

	entries, err := s.catalog.List(ctx)
	if err != nil {
		return nil, 0, fmt.Errorf("load AI Provider catalog for version check failed: %w", err)
	}

	probeCtx, cancel := context.WithTimeout(ctx, inventoryTimeout)
	defer cancel()
	results := make([]model.AIProviderVersionInfo, len(entries))
	var checks errgroup.Group
	checks.SetLimit(checkConcurrency)
	for i, entry := range entries {
		checks.Go(func() error {
			if err := ctx.Err(); err != nil {
				return err
			}
			results[i] = s.inspect(probeCtx, entry)
			return nil
		})
	}
	if err := checks.Wait(); err != nil {
		return nil, 0, err
	}
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}

	infos := make([]model.AIProviderVersionInfo, 0, len(results))
	for _, info := range results {
		if info.AIProviderID != "" {
			infos = append(infos, info)
		}
	}
	s.cached, s.checkedAt = infos, time.Now()
	return cloneInfos(infos), s.checkedAt.UnixMilli(), nil
}

func (s *Service) inspect(ctx context.Context, entry catalog.Entry) model.AIProviderVersionInfo {
	var id, cliEnvKey string
	var definition model.AIProviderRuntimeDefinition
	var spec aiproviderinstall.InstallSpec
	switch {
	case entry.Builtin != nil && !entry.Builtin.Deprecated:
		id, definition = entry.Builtin.AIProviderID, entry.Builtin.RuntimeDefinition()
		spec, cliEnvKey = entry.Builtin.Install, entry.Builtin.CLIExecutableEnv
	case entry.Custom != nil && entry.Custom.Lifecycle == model.AIProviderLifecycleActive:
		id, definition = entry.Custom.AIProviderID, currentCustomDefinition(*entry.Custom)
	default:
		return model.AIProviderVersionInfo{}
	}

	checker := aiproviderinstall.Checker{}
	installed := checker.Check(aiproviderinstall.Definition{Bin: definition.Bin, ACPProgram: definition.ACPProgram})
	if !installed.Installed {
		return model.AIProviderVersionInfo{}
	}

	env := s.env(id)
	platform := aiproviderinstall.CurrentPlatform()
	info := model.AIProviderVersionInfo{AIProviderID: id}
	target, err := checker.UpgradeTarget(installed, cliEnvKey, env)
	if err != nil {
		info.UpgradeInstructions = err.Error()
		info.Components = []model.AIProviderVersionComponent{{Name: definition.Bin, Kind: "binary", Error: err.Error()}}
		return info
	}
	installed = target
	info.ExecutablePath = installed.Bin.ResolvedPath
	steps, err := spec.UpgradePlan(ctx, platform, installed, env)
	if err != nil {
		info.UpgradeInstructions = err.Error()
	}
	for _, step := range steps {
		info.UpgradeCommands = append(info.UpgradeCommands, step.Display)
	}
	info.UpgradeSupported = len(info.UpgradeCommands) > 0

	if spec.VersionPackage != "" || len(spec.VersionPackageByMajor) > 0 || spec.VersionURL != "" || spec.NativeVersionURL != "" {
		info.Components = append(info.Components, inspectPublishedCLI(ctx, installed.Bin, spec, env))
	} else {
		for _, pkg := range spec.NPMPackages(platform) {
			executable := spec.NPMExecutable(platform, installed, pkg)
			info.Components = append(info.Components, inspectNPMPackage(ctx, executable, pkg, env))
		}
		if len(info.Components) == 0 || spec.HasNonNPMSteps(platform) {
			info.Components = append(info.Components, binaryComponent(ctx, installed.Bin, env))
		}
	}

	if spec.ACPRegistryID != "" {
		current, latest, err := aiproviderinstall.OfficialAntigravityACPVersions(ctx, env)
		info.Components = append(info.Components, withLatest(model.AIProviderVersionComponent{
			Name: aiproviderinstall.AntigravityACPProgram, Kind: "binary", CurrentVersion: current,
		}, latest, err))
	}
	for _, component := range info.Components {
		info.UpdateAvailable = info.UpdateAvailable || component.UpdateAvailable
	}
	return info
}

func binaryComponent(ctx context.Context, executable aiproviderinstall.ExecutableStatus, env map[string]string) model.AIProviderVersionComponent {
	current, err := inspectBinary(ctx, executable.ResolvedPath, env)
	return withLatest(model.AIProviderVersionComponent{
		Name: executable.Executable, Kind: "binary", CurrentVersion: current,
	}, "", err)
}

func inspectPublishedCLI(ctx context.Context, executable aiproviderinstall.ExecutableStatus, spec aiproviderinstall.InstallSpec, env map[string]string) model.AIProviderVersionComponent {
	component := binaryComponent(ctx, executable, env)
	if component.CurrentVersion == "" {
		return component
	}
	versionURL := spec.VersionURL
	pkg := spec.VersionPackage
	switch {
	case spec.UsesNativeRelease(executable.ResolvedPath):
		versionURL, pkg = spec.NativeVersionURL, ""
	case len(spec.VersionPackageByMajor) > 0:
		if version, ok := parseSemanticVersion(component.CurrentVersion); ok && spec.VersionPackageByMajor[version.core[0]] != "" {
			pkg = spec.VersionPackageByMajor[version.core[0]]
		}
	}
	if versionURL != "" {
		latest, err := inspectLatestVersionURL(ctx, versionURL, httputil.AIProviderProxyFromEnv(env))
		return withLatest(component, latest, err)
	}
	if pkg != "" {
		latest, err := inspectNPMLatest(ctx, pkg, env)
		return withLatest(component, latest, err)
	}
	return component
}

func inspectNPMPackage(ctx context.Context, executable aiproviderinstall.ExecutableStatus, pkg string, env map[string]string) model.AIProviderVersionComponent {
	current, found, err := executable.NPMVersion(pkg)
	component := model.AIProviderVersionComponent{Name: pkg, Kind: "npm", CurrentVersion: current}
	if err != nil {
		return withLatest(component, "", err)
	}
	if !found {
		component = binaryComponent(ctx, executable, env)
	}
	if component.CurrentVersion == "" {
		return component
	}
	latest, err := inspectNPMLatest(ctx, pkg, env)
	return withLatest(component, latest, err)
}

func withLatest(component model.AIProviderVersionComponent, latest string, err error) model.AIProviderVersionComponent {
	if err != nil {
		component.Error = err.Error()
	}
	component.LatestVersion = latest
	component.UpdateAvailable = semanticVersionLess(component.CurrentVersion, latest)
	return component
}

func inspectBinary(ctx context.Context, binary string, env map[string]string) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, binaryTimeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := executil.CommandContext(probeCtx, binary, "--version")
	cmd.Env = executil.AIProviderEnv(cmd, env)
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	if err != nil {
		if probeCtx.Err() != nil {
			err = fmt.Errorf("%w: %w", probeCtx.Err(), err)
		}
		return "", commandError([]string{binary, "--version"}, err, stdout.String(), stderr.String())
	}
	match := versionPattern.FindStringSubmatch(stdout.String() + "\n" + stderr.String())
	if len(match) < 2 {
		return "", fmt.Errorf("%s --version returned no semantic version\nstdout:\n%s\nstderr:\n%s", binary, stdout.String(), stderr.String())
	}
	return match[1], nil
}

func inspectNPMLatest(ctx context.Context, pkg string, env map[string]string) (string, error) {
	stdout, stderr, exitCode, err := runCommand(ctx, npmCommandTimeout, env, "npm", "view", pkg, "version", "--json")
	if err != nil || exitCode != 0 {
		return "", commandError([]string{"npm", "view", pkg, "version", "--json"}, err, stdout, stderr)
	}
	var version string
	if err := json.Unmarshal([]byte(stdout), &version); err != nil {
		return "", fmt.Errorf("parse latest npm version for %q failed: %v\nstdout:\n%s\nstderr:\n%s", pkg, err, stdout, stderr)
	}
	if _, ok := parseSemanticVersion(version); !ok {
		return "", fmt.Errorf("npm view returned an invalid version for %q: %q", pkg, version)
	}
	return version, nil
}

func inspectLatestVersionURL(ctx context.Context, versionURL string, proxy httputil.AIProviderProxyConfig) (string, error) {
	requestCtx, cancel := context.WithTimeout(ctx, binaryTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(requestCtx, http.MethodGet, versionURL, nil)
	if err != nil {
		return "", fmt.Errorf("build latest-version request for %q failed: %w", versionURL, err)
	}
	client := proxy.Client()
	defer client.CloseIdleConnections()
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch latest version from %q failed: %w", versionURL, err)
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if readErr != nil {
		return "", fmt.Errorf("read latest version from %q failed: %w", versionURL, readErr)
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return "", fmt.Errorf(
			"fetch latest version from %q failed: HTTP %d: %s",
			versionURL,
			resp.StatusCode,
			strings.TrimSpace(string(body)),
		)
	}
	version := strings.TrimSpace(string(body))
	if _, ok := parseSemanticVersion(version); !ok {
		return "", fmt.Errorf("latest version endpoint %q returned invalid semver %q", versionURL, version)
	}
	return version, nil
}

func runCommand(ctx context.Context, timeout time.Duration, env map[string]string, program string, args ...string) (string, string, int, error) {
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := executil.CommandContext(commandCtx, program, args...)
	cmd.Env = executil.AIProviderEnv(cmd, env)
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	if err != nil && commandCtx.Err() != nil {
		err = fmt.Errorf("%w: %w", commandCtx.Err(), err)
	}
	exitCode := -1
	if cmd.ProcessState != nil {
		exitCode = cmd.ProcessState.ExitCode()
	}
	return stdout.String(), stderr.String(), exitCode, err
}

func commandError(command []string, runErr error, stdout, stderr string) error {
	return fmt.Errorf("run %q failed: %v\nstdout:\n%s\nstderr:\n%s", strings.Join(command, " "), runErr, stdout, stderr)
}

type parsedVersion struct {
	core       [3]int64
	prerelease []string
}

func semanticVersionLess(current, latest string) bool {
	left, leftOK := parseSemanticVersion(current)
	right, rightOK := parseSemanticVersion(latest)
	if !leftOK || !rightOK {
		return false
	}
	for index := range left.core {
		if left.core[index] != right.core[index] {
			return left.core[index] < right.core[index]
		}
	}
	if len(left.prerelease) == 0 || len(right.prerelease) == 0 {
		return len(left.prerelease) > 0 && len(right.prerelease) == 0
	}
	limit := len(left.prerelease)
	if len(right.prerelease) < limit {
		limit = len(right.prerelease)
	}
	for index := 0; index < limit; index++ {
		if left.prerelease[index] == right.prerelease[index] {
			continue
		}
		leftNumber, leftErr := strconv.ParseInt(left.prerelease[index], 10, 64)
		rightNumber, rightErr := strconv.ParseInt(right.prerelease[index], 10, 64)
		switch {
		case leftErr == nil && rightErr == nil:
			return leftNumber < rightNumber
		case leftErr == nil:
			return true
		case rightErr == nil:
			return false
		default:
			return left.prerelease[index] < right.prerelease[index]
		}
	}
	return len(left.prerelease) < len(right.prerelease)
}

func parseSemanticVersion(value string) (parsedVersion, bool) {
	value = strings.TrimPrefix(strings.TrimSpace(value), "v")
	value = strings.SplitN(value, "+", 2)[0]
	parts := strings.SplitN(value, "-", 2)
	coreParts := strings.Split(parts[0], ".")
	if len(coreParts) != 3 {
		return parsedVersion{}, false
	}
	var parsed parsedVersion
	for index, part := range coreParts {
		number, err := strconv.ParseInt(part, 10, 64)
		if err != nil || number < 0 {
			return parsedVersion{}, false
		}
		parsed.core[index] = number
	}
	if len(parts) == 2 && parts[1] != "" {
		parsed.prerelease = strings.Split(parts[1], ".")
	}
	return parsed, true
}

func currentCustomDefinition(aiProvider model.CustomAIProvider) model.AIProviderRuntimeDefinition {
	for _, revision := range aiProvider.Revisions {
		if revision.Revision == aiProvider.CurrentRevision {
			return revision.Definition
		}
	}
	return model.AIProviderRuntimeDefinition{}
}

func cloneInfos(in []model.AIProviderVersionInfo) []model.AIProviderVersionInfo {
	out := make([]model.AIProviderVersionInfo, len(in))
	copy(out, in)
	for index := range out {
		out[index].UpgradeCommands = append([]string(nil), in[index].UpgradeCommands...)
		out[index].Components = append([]model.AIProviderVersionComponent(nil), in[index].Components...)
	}
	return out
}
