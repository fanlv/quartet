package install

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/fanlv/sophia/backend/pkg/executil"
)

// UpgradeTarget honors a CLI explicitly selected by an ACP adapter.
func (c Checker) UpgradeTarget(installed Status, envKey string, env map[string]string) (Status, error) {
	if envKey == "" {
		return installed, nil
	}
	program, configured := env[envKey]
	if !configured {
		program = os.Getenv(envKey)
	}
	if program == "" {
		return installed, nil
	}
	executable := c.checkExecutable(program)
	if !executable.Installed {
		return installed, fmt.Errorf("%s selects %q: %s", envKey, program, executable.Error)
	}
	executable.Executable = installed.Bin.Executable
	installed.Bin = executable
	return installed, nil
}

// UpgradePlan chooses commands for the installation the backend can actually run.
func (s InstallSpec) UpgradePlan(ctx context.Context, platform Platform, installed Status, env map[string]string) ([]InstallStep, error) {
	bin := installed.Bin
	steps := s.StepsForUpgradePath(platform, bin.ResolvedPath)
	if len(steps) == 0 {
		return nil, nil
	}
	native := s.UsesNativeRelease(bin.ResolvedPath)
	var npmRoot string
	for i, step := range steps {
		if !native && (step.Program == bin.Executable || s.Method == InstallMethodScript && s.VersionPackage != "") {
			// A CLI updater or installer may pick another delivery channel.
			// For a known npm launcher, stay with the installed package.
			if pkg := s.installedCLIPackage(platform, installed); pkg != "" {
				step = NPMStep(pkg + "@latest")
			}
		}
		if pkg, isNPM := npmInstallPackage(step); isNPM {
			executable := s.NPMExecutable(platform, installed, pkg)
			dir := npmPackageDir(executable, pkg)
			if dir == "" {
				if err := managedUpgradeError(executable); err != nil {
					return nil, err
				}
				return nil, fmt.Errorf("%s at %q is not provided by npm package %s; update it on the Sophia server using its original installation method", executable.Executable, executable.ResolvedPath, pkg)
			}
			if npmRoot == "" {
				var err error
				npmRoot, err = globalNPMRoot(ctx, env)
				if err != nil {
					return nil, err
				}
			}
			expected := filepath.Join(realPath(npmRoot), filepath.FromSlash(pkg))
			if !pathWithin(dir, expected) || !pathWithin(expected, dir) {
				return nil, fmt.Errorf("%s at %q is outside the active global npm installation (%s); update it from its original package manager or npm environment on the Sophia server", executable.Executable, executable.ResolvedPath, npmRoot)
			}
		} else {
			if err := managedUpgradeError(bin); err != nil {
				return nil, err
			}
			if step.Program == bin.Executable {
				step.Program = bin.ResolvedPath
			}
		}
		steps[i] = step
	}
	return steps, nil
}

func (s InstallSpec) installedCLIPackage(platform Platform, installed Status) string {
	// The catalog's self-updater handles packages that change names by major.
	if len(s.VersionPackageByMajor) > 0 {
		return ""
	}
	packages := s.NPMPackages(platform)
	if s.VersionPackage != "" {
		packages = []string{s.VersionPackage}
	}
	for _, pkg := range packages {
		if s.NPMExecutable(platform, installed, pkg) == installed.Bin && npmPackageDir(installed.Bin, pkg) != "" {
			return pkg
		}
	}
	return ""
}

func globalNPMRoot(ctx context.Context, env map[string]string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := executil.CommandContext(ctx, "npm", "root", "-g")
	cmd.WaitDelay = time.Second
	cmd.Env = executil.AIProviderEnv(cmd, env)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("npm root -g: %w\nstdout:\n%s\nstderr:\n%s", err, &stdout, &stderr)
	}
	dir := strings.TrimSpace(stdout.String())
	if !filepath.IsAbs(dir) {
		return "", fmt.Errorf("npm root -g returned an invalid package root:\n%s\nstderr:\n%s", &stdout, &stderr)
	}
	return dir, nil
}

// NPMExecutable returns the CLI or ACP adapter provided by a catalog package.
func (s InstallSpec) NPMExecutable(platform Platform, installed Status, pkg string) ExecutableStatus {
	for _, step := range s.StepsForInstall(platform) {
		if name, _ := npmInstallPackage(step); name == pkg && step.IfMissingExecutable == installed.ACPProgram.Executable {
			return installed.ACPProgram
		}
	}
	return installed.Bin
}

// NPMVersion reads the package that owns this launcher, which can differ from
// the package of the same name under the shell's default npm prefix.
func (e ExecutableStatus) NPMVersion(pkg string) (version string, found bool, err error) {
	dir := npmPackageDir(e, pkg)
	if dir == "" {
		return "", false, nil
	}
	filename := filepath.Join(dir, "package.json")
	raw, err := os.ReadFile(filename)
	if err != nil {
		return "", true, fmt.Errorf("read %q: %w", filename, err)
	}
	var metadata struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &metadata); err != nil {
		return "", true, fmt.Errorf("read %q: %w", filename, err)
	}
	if metadata.Version == "" {
		return "", true, fmt.Errorf("%q has no version", filename)
	}
	return metadata.Version, true, nil
}

func npmPackageDir(executable ExecutableStatus, pkg string) string {
	if !executable.Installed {
		return ""
	}
	resolved := realPath(executable.ResolvedPath)
	suffix := "/node_modules/" + pkg
	if runtime.GOOS == "windows" {
		suffix = strings.ToLower(suffix)
	}
	for dir := filepath.Dir(resolved); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		path := filepath.ToSlash(dir)
		if runtime.GOOS == "windows" {
			path = strings.ToLower(path)
		}
		if strings.HasSuffix(path, suffix) {
			return dir
		}
	}
	// On Windows npm writes a launcher beside node_modules instead of a symlink.
	if runtime.GOOS == "windows" && strings.EqualFold(filepath.Ext(resolved), ".cmd") {
		shim, err := os.ReadFile(resolved)
		target := strings.ToLower(filepath.Join("node_modules", filepath.FromSlash(pkg)) + string(filepath.Separator))
		if err == nil && strings.Contains(strings.ToLower(string(shim)), target) {
			return realPath(filepath.Join(filepath.Dir(resolved), filepath.FromSlash(suffix[1:])))
		}
	}
	return ""
}

func realPath(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return resolved
	}
	return path
}

func managedUpgradeError(executable ExecutableStatus) error {
	manager := externalPackageManager(executable.ResolvedPath)
	if manager == "" {
		manager = externalPackageManager(realPath(executable.ResolvedPath))
	}
	if manager == "" {
		return nil
	}
	return fmt.Errorf("%s at %q is managed by %s; update it through %s on the Sophia server", executable.Executable, executable.ResolvedPath, manager, manager)
}

func externalPackageManager(path string) string {
	path = strings.ToLower(filepath.ToSlash(path))
	switch {
	case strings.Contains(path, "/cellar/"), strings.Contains(path, "/caskroom/"):
		return "Homebrew"
	case strings.HasPrefix(path, "/nix/store/"):
		return "Nix"
	case strings.HasPrefix(path, "/snap/"), strings.HasPrefix(path, "/var/lib/snapd/"):
		return "Snap"
	case strings.Contains(path, "/mise/installs/"):
		return "mise"
	case strings.Contains(path, "/.volta/"), strings.Contains(path, "/volta/tools/image/"):
		return "Volta"
	case strings.Contains(path, "/node_modules/.pnpm/"):
		return "pnpm"
	case strings.Contains(path, "/scoop/apps/"), strings.Contains(path, "/scoop/shims/"):
		return "Scoop"
	case strings.Contains(path, "/winget/packages/"):
		return "WinGet"
	case strings.Contains(path, "/codex.app/"):
		return "the Codex desktop app"
	case strings.HasPrefix(path, "/usr/bin/"):
		return "the system package manager"
	default:
		return ""
	}
}
