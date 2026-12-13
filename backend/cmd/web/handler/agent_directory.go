package handler

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/agent"
	"github.com/fanlv/quartet/backend/types/model"
)

// GitBranch reports the current git branch for a directory so the composer's
// directory row can show it next to the path. Returns an empty branch string
// when the directory is not inside a git repository (or HEAD is detached).
func (h *Handler) GitBranch(ctx context.Context, c *app.RequestContext) {
	dir := strings.TrimSpace(string(c.Query("path")))
	if dir == "" {
		httputil.BadRequest(c, "path is required")
		return
	}
	c.JSON(http.StatusOK, map[string]any{
		"code":   0,
		"branch": agent.GitBranch(dir),
	})
}

// AgentDefaultWorkdir returns the path the new-agent dialog should
// prefill into its directory picker.
func (h *Handler) AgentDefaultWorkdir(ctx context.Context, c *app.RequestContext) {
	c.JSON(http.StatusOK, map[string]any{
		"code":    0,
		"workdir": agent.DefaultWorkdir(),
	})
}

func (h *Handler) validateAgentDefaults(ctx context.Context, aiProviderID, modelID string) error {
	if aiProviderID == "" {
		if modelID != "" {
			return fmt.Errorf("defaultModel requires defaultAIProvider")
		}
		return nil
	}
	entry, found, err := h.aiProviderCatalog.Find(ctx, aiProviderID)
	if err != nil {
		return fmt.Errorf("resolve default AIProviderID %q failed: %w", aiProviderID, err)
	}
	if !found {
		return fmt.Errorf("default AIProviderID %q does not exist", aiProviderID)
	}
	switch entry.Source {
	case model.AIProviderCatalogSourceBuiltin:
		if entry.Builtin == nil || entry.Builtin.Deprecated {
			return fmt.Errorf("default AIProviderID %q is not active", aiProviderID)
		}
	case model.AIProviderCatalogSourceCustom:
		if entry.Custom == nil || entry.Custom.Lifecycle != model.AIProviderLifecycleActive {
			return fmt.Errorf("default AIProviderID %q is not active", aiProviderID)
		}
	default:
		return fmt.Errorf("default AIProviderID %q is not active", aiProviderID)
	}
	return nil
}
