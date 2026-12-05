package usage

import (
	"context"
	"fmt"
	"regexp"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/aiprovider/runtimeenv"
	"github.com/fanlv/quartet/backend/services/config"
	"github.com/fanlv/quartet/backend/types/model"
)

// Service fetches current subscription / quota information for supported ACP
// AI Providers. Each call fetches live data; clients own their short-lived display
// caches.
type Service interface {
	CodexUsage(ctx context.Context) (*model.CodexUsage, error)
	ClaudeUsage(ctx context.Context) (*model.ClaudeUsage, error)
	// AntigravityUsage returns the Antigravity (agy) plan quota + agy CLI
	// version, read from the local agy language-server RPC.
	AntigravityUsage(ctx context.Context) (*model.AntigravityUsage, error)
	// KimiUsage returns the Kimi Code plan quota + kimi CLI version, read from
	// the kimi usages endpoint with the local kimi CLI's OAuth credentials.
	KimiUsage(ctx context.Context) (*model.KimiUsage, error)
	// QoderUsage returns the QoderCN credits quota + qoderclicn CLI version,
	// read from the openapi quota endpoint with the local CLI's decrypted token.
	QoderUsage(ctx context.Context) (*model.QoderUsage, error)
	// CursorUsage returns the Cursor plan quota + cursor-agent CLI version,
	// read from cursor.com's usage-summary endpoint and the Grok Bot usage RPC
	// with the cursor-agent CLI's locally stored login token.
	CursorUsage(ctx context.Context) (*model.CursorUsage, error)
	// CodeBuddyUsage returns the CodeBuddy CLI version plus the monthly quota
	// and current-month spend from the company Token 看板 OpenAPI,
	// authenticated with the TAI personal access token the user configured in
	// the CodeBuddy AI Provider's ACP env vars (CODEBUDDY_TOKEN_DASHBOARD_PAT).
	// Returns a nil snapshot (no error) when the PAT is not configured: the
	// quota view is opt-in, so an unconfigured AI Provider simply has no quota view.
	CodeBuddyUsage(ctx context.Context) (*model.CodeBuddyUsage, error)
	// AIProviderVersion returns the installed CLI version of a known ACP AI Provider,
	// resolved from its serve command. Used by AI Providers that have no quota view.
	AIProviderVersion(ctx context.Context, command string) (string, error)
}

type serviceImpl struct {
	settings config.SettingsService
	catalog  *catalog.Service

	// agy is a short-lived per-request process, so a usage poll frequently misses
	// its live window. These fields hold the last successful Antigravity quota so
	// AntigravityUsage can fall back to it instead of failing. See antigravity.go.
	agyMu       sync.Mutex
	agyCache    *model.AntigravityUsage
	agyCachedAt time.Time
	agyOAuthMu  sync.Mutex

	// CodeBuddy quota changes slowly (a monthly cumulative spend), so
	// CodeBuddyUsage caches the last successful snapshot for a short TTL
	// instead of hitting the Token 看板 OpenAPI on every AI 提供商 switch. The
	// cache records the PAT it was fetched with, so rotating the token
	// invalidates it immediately. See codebuddy.go.
	codebuddyMu       sync.Mutex
	codebuddyCache    *model.CodeBuddyUsage
	codebuddyToken    string
	codebuddyCachedAt time.Time
}

// NewService builds the usage service. It depends on settings for effective ACP
// environments and on the catalog for resolving custom AI Provider binaries.
func NewService(settings config.SettingsService, aiProviderCatalog *catalog.Service) Service {
	return &serviceImpl{settings: settings, catalog: aiProviderCatalog}
}

// acpCommandByBin resolves an ACP AI Provider's full serve command from the
// known-ai-provider registry (e.g. "codex" -> "codex-acp").
func acpCommandByBin(bin string) string {
	for _, a := range probe.KnownACPAIProviders {
		if a.Bin == bin {
			return a.Command
		}
	}
	return ""
}

func (s *serviceImpl) effectiveACPEnv(aiProviderID string) map[string]string {
	if s.settings == nil {
		return nil
	}
	return (runtimeenv.Resolver{}).Effective(aiProviderID, s.settings.GetACPEnvVars(aiProviderID))
}

var semverRe = regexp.MustCompile(`\d+\.\d+\.\d+`)

// AIProviderVersion returns the installed CLI version for a known ACP AI Provider,
// resolved from its serve command (e.g. "opencode acp" -> runs
// `opencode --version`). It errors only when command is not a known ACP AI Provider;
// an AI Provider whose binary advertises no parseable version yields "" with no error
// so the UI simply shows nothing for it.
func (s *serviceImpl) AIProviderVersion(ctx context.Context, command string) (string, error) {
	if bin, ok := probe.HeadlessBin(command); ok {
		return binVersion(ctx, bin, s.effectiveACPEnv(command)), nil
	}
	if s.catalog != nil {
		aiProvider, found, err := s.catalog.Resolve(ctx, command)
		if err != nil {
			return "", fmt.Errorf("resolve ACP AI Provider %q for version probe failed: %w", command, err)
		}
		if found {
			return binVersion(ctx, aiProvider.Bin, s.effectiveACPEnv(aiProvider.AIProviderID)), nil
		}
	}
	return "", fmt.Errorf("unknown ACP AI Provider command %q", command)
}

// binVersion runs `<bin> --version` and returns the first semver found in
// stdout, prefixed with "v" (e.g. "v1.17.18"), or "" on any failure. `--version`
// is the near-universal convention across the known AI Provider CLIs — traex, opencode,
// codex, claude, grok, qoder, ... all print a semver to stdout for it.
// Reads stdout only so a warning printed to stderr can't false-match a version.
func binVersion(ctx context.Context, bin string, env map[string]string) string {
	if bin == "" {
		return ""
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := executil.CommandContext(cctx, bin, "--version")
	cmd.Env = executil.AIProviderEnv(cmd, env)
	out, err := cmd.Output()
	if err != nil {
		logger.Warnf(ctx, "[AI Provider.usage] bin version probe failed: bin=%q err=%v", bin, err)
		return ""
	}
	m := semverRe.Find(out)
	if m == nil {
		return ""
	}
	return "v" + string(m)
}
