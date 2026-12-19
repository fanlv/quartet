package probe

import (
	"context"
	"errors"
	"fmt"

	"github.com/fanlv/sophia/backend/pkg/logger"
	"github.com/fanlv/sophia/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/sophia/backend/services/aiprovider/install"
	"github.com/fanlv/sophia/backend/types/model"
)

// Sentinel errors of the built-in install flow; the HTTP layer maps them with
// errors.Is. Messages are wrapped with full context before reaching users.
var (
	ErrUnknownAIProviderID    = errors.New("unknown built-in AI Provider id")
	ErrAIProviderDeprecated   = errors.New("built-in AI Provider is deprecated")
	ErrManualInstallOnly      = errors.New("built-in AI Provider only supports manual installation")
	ErrAIProviderNotInstalled = errors.New("built-in AI Provider is not installed")
	ErrManualUpgradeOnly      = errors.New("installed AI Provider requires manual upgrade")
	ErrNotUninstallable       = errors.New("built-in AI Provider does not support automatic uninstall")
)

// installEnv returns the ACP environment configured for a built-in AI Provider. Every
// preset install, upgrade and uninstall step runs with it, so an AI Provider that
// needs a variable such as a proxy to reach its own vendor can be installed
// and removed with the same settings its runtime uses.
func (s *CacheService) installEnv(def ACPAIProviderDef) map[string]string {
	if s == nil || s.aiProviderEnv == nil {
		return nil
	}
	return s.aiProviderEnv(def.AIProviderID)
}

// InstallBuiltinAIProvider runs the preset install flow declared by the catalog
// entry for aiProviderID: execute the preset steps (skipped when already
// installed), re-run the unified installation check, then — only when
// installed — run a full ACP validation. The returned result carries every
// step's complete output, the recheck outcome, and the validation outcome;
// a failing install or validation is reported inside the result, not as an
// error. Errors are reserved for requests that cannot start an install at
// all (unknown/deprecated/manual-only AI Provider, another install in flight).
func (s *CacheService) InstallBuiltinAIProvider(ctx context.Context, aiProviderID string) (*model.AIProviderInstallResult, error) {
	return s.runBuiltinAIProviderInstall(ctx, aiProviderID, false)
}

// UpgradeBuiltinAIProvider rechecks which CLI the host would launch and runs
// the catalog upgrade plan for that installation.
func (s *CacheService) UpgradeBuiltinAIProvider(ctx context.Context, aiProviderID string) (*model.AIProviderInstallResult, error) {
	return s.runBuiltinAIProviderInstall(ctx, aiProviderID, true)
}

func (s *CacheService) runBuiltinAIProviderInstall(ctx context.Context, aiProviderID string, upgrade bool) (*model.AIProviderInstallResult, error) {
	def, ok := FindACPAIProviderByID(aiProviderID)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownAIProviderID, aiProviderID)
	}
	if def.Deprecated {
		return nil, fmt.Errorf("%w: %q (%s)", ErrAIProviderDeprecated, aiProviderID, def.DisplayName)
	}
	platform := aiproviderinstall.CurrentPlatform()
	if (!upgrade && !def.Install.AutoInstallable(platform)) || (upgrade && !def.Install.AutoUpgradeable(platform)) {
		return nil, fmt.Errorf("%w: %q (%s): %s", ErrManualInstallOnly, aiProviderID, def.DisplayName, def.Install.Instructions)
	}

	release, err := aiproviderinstall.BeginOperation()
	if err != nil {
		return nil, err
	}
	defer release()

	checker := aiproviderinstall.Checker{}
	definition := aiproviderinstall.Definition{Bin: def.Bin, ACPProgram: def.ACPProgram}
	result := &model.AIProviderInstallResult{AIProviderID: aiProviderID, Steps: []model.AIProviderInstallStepResult{}}
	precheck := checker.Check(definition)
	if upgrade && !precheck.Installed {
		return nil, fmt.Errorf("%w: %q (%s): %s", ErrAIProviderNotInstalled, aiProviderID, def.DisplayName, precheck.Error)
	}

	if upgrade || !precheck.Installed {
		env := s.installEnv(def)
		stepsToRun := def.Install.StepsForInstall(platform)
		if upgrade {
			target, targetErr := checker.UpgradeTarget(precheck, def.CLIExecutableEnv, env)
			if targetErr != nil {
				return nil, fmt.Errorf("%w: %s: %w", ErrManualUpgradeOnly, def.DisplayName, targetErr)
			}
			stepsToRun, err = def.Install.UpgradePlan(ctx, platform, target, env)
			if err != nil {
				return nil, fmt.Errorf("%w: %s: %w", ErrManualUpgradeOnly, def.DisplayName, err)
			}
		}
		for _, step := range aiproviderinstall.RunSteps(ctx, stepsToRun, env) {
			result.Steps = append(result.Steps, model.AIProviderInstallStepResult{
				Display:    step.Display,
				Stdout:     step.Stdout,
				Stderr:     step.Stderr,
				ExitCode:   step.ExitCode,
				TimedOut:   step.TimedOut,
				Error:      step.Error,
				DurationMs: step.DurationMs,
			})
		}
		s.InvalidateAIProvider(aiProviderID)
	}
	defer func() {
		if err := s.PersistNow(ctx); err != nil {
			logger.Warnf(ctx, "[probe] persist ACP cache after install: AI Provider=%s err=%v", aiProviderID, err)
		}
	}()

	// Unified recheck after the steps: a zero exit status with the binaries
	// still missing from the backend PATH still counts as not installed.
	recheck := checker.Check(definition)
	result.Installed = recheck.Installed
	if !recheck.Installed {
		result.InstallError = recheck.Error
		return result, nil
	}
	for _, step := range result.Steps {
		if step.ExitCode == 0 && !step.TimedOut && step.Error == "" {
			continue
		}
		result.InstallError = fmt.Sprintf(
			"preset install step failed: %s (exit_code=%d timed_out=%t error=%s)",
			step.Display,
			step.ExitCode,
			step.TimedOut,
			step.Error,
		)
		return result, nil
	}

	validation := &model.AIProviderValidationResult{}
	binding := catalog.BindingForBuiltin(def)
	entry, validateErr := ValidateBinding(ctx, binding, aiProviderEnvVersion(def.AIProviderID), nil)
	validation.AuthenticationRequired = entry.AuthenticationRequired
	if err := validateErr; err != nil {
		validation.Error = err.Error()
	} else {
		validation.OK = true
	}
	result.Validation = validation
	return result, nil
}

// UninstallBuiltinAIProvider runs the platform-specific automatic uninstall flow
// for aiProviderID, then re-runs the unified installation check.
// The returned result carries every step's complete output and the recheck
// outcome — a successful uninstall leaves Installed false. Unlike install,
// no ACP validation runs afterward. Errors are reserved for requests that
// cannot start an uninstall at all (unknown AI Provider, not uninstallable, another
// install/uninstall in flight).
func (s *CacheService) UninstallBuiltinAIProvider(ctx context.Context, aiProviderID string) (*model.AIProviderInstallResult, error) {
	def, ok := FindACPAIProviderByID(aiProviderID)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownAIProviderID, aiProviderID)
	}
	platform := aiproviderinstall.CurrentPlatform()
	if !def.Install.AutoUninstallable(platform) {
		return nil, fmt.Errorf("%w: %q (%s)", ErrNotUninstallable, aiProviderID, def.DisplayName)
	}

	release, err := aiproviderinstall.BeginOperation()
	if err != nil {
		return nil, err
	}
	defer release()

	checker := aiproviderinstall.Checker{}
	definition := aiproviderinstall.Definition{Bin: def.Bin, ACPProgram: def.ACPProgram}
	result := &model.AIProviderInstallResult{AIProviderID: aiProviderID, Steps: []model.AIProviderInstallStepResult{}}

	for _, step := range aiproviderinstall.RunSteps(ctx, def.Install.StepsForUninstall(platform), s.installEnv(def)) {
		result.Steps = append(result.Steps, model.AIProviderInstallStepResult{
			Display:    step.Display,
			Stdout:     step.Stdout,
			Stderr:     step.Stderr,
			ExitCode:   step.ExitCode,
			TimedOut:   step.TimedOut,
			Error:      step.Error,
			DurationMs: step.DurationMs,
		})
	}

	// Recheck after removal: a zero exit status with the binaries still on the
	// backend PATH still counts as installed (uninstall did not take effect).
	recheck := checker.Check(definition)
	result.Installed = recheck.Installed
	if recheck.Installed {
		result.InstallError = fmt.Sprintf(
			"AI Provider remains installed after uninstall: bin=%q ACP program=%q",
			recheck.Bin.ResolvedPath,
			recheck.ACPProgram.ResolvedPath,
		)
	}
	s.InvalidateAIProvider(aiProviderID)
	if err := s.PersistNow(ctx); err != nil {
		logger.Warnf(ctx, "[probe] persist ACP cache after uninstall failed: AI Provider=%s err=%v", aiProviderID, err)
	}
	return result, nil
}
