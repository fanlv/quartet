package handler

import (
	"context"
	"fmt"

	pkgacp "github.com/fanlv/quartet/backend/pkg/acp"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/aiprovider/textgen"
	"github.com/fanlv/quartet/backend/types/model"
)

func (h *Handler) generateText(ctx context.Context, role model.AIProviderRoleConfig, prompt, content string) (string, error) {
	resolved, found, err := h.aiProviderCatalog.Resolve(ctx, role.AIProviderID)
	if err != nil {
		return "", fmt.Errorf("resolve one-shot AIProviderID %q failed: %w", role.AIProviderID, err)
	}
	if !found {
		return "", fmt.Errorf("resolve one-shot AIProviderID %q failed: AI Provider does not exist", role.AIProviderID)
	}
	if resolved.Deprecated {
		return "", fmt.Errorf("one-shot AIProviderID %q is deprecated", resolved.AIProviderID)
	}
	if resolved.Lifecycle != model.AIProviderLifecycleActive {
		return "", fmt.Errorf("one-shot AIProviderID %q lifecycle is %q, want %q", resolved.AIProviderID, resolved.Lifecycle, model.AIProviderLifecycleActive)
	}
	if !resolved.SupportsHeadlessPrint {
		return "", fmt.Errorf("one-shot AIProviderID %q does not support one-shot text generation", resolved.AIProviderID)
	}
	binding := model.AIProviderRuntimeBinding{
		AIProviderID: resolved.AIProviderID,
		Revision:     resolved.Revision,
		RuntimeKey:   resolved.RuntimeKey,
		Definition:   resolved.Definition,
	}
	releaseExecution, ok := h.aiProviderExecutions.acquireExecution(binding.AIProviderID)
	if !ok {
		return "", fmt.Errorf("one-shot AIProviderID %q cannot execute: AI Provider deletion or credential update is in progress", binding.AIProviderID)
	}
	defer releaseExecution()
	if err := h.ensureBindingAvailable(ctx, binding); err != nil {
		return "", err
	}

	role.AIProviderID = binding.AIProviderID
	switch role.AIProviderID {
	case "codex":
		trackedCtx, release, err := pkgacp.TrackRuntimeOperation(ctx, role.AIProviderID)
		if err != nil {
			return "", err
		}
		// Account switching waits for the CLI to exit while holding the
		// account store lock. Release the operation before reading the store.
		defer h.saveCodexCredentials(ctx)
		defer release()
		ctx = trackedCtx
	case "opencode":
		// OpenCode 2 identifies a reasoning variant together with its model.
		if role.ModelID == "" && role.ACPThoughtLevel != "" && role.ACPThoughtLevel != "default" {
			envVersion := h.settingsService.GetACPEnvVersion(binding.AIProviderID)
			if entry, ok := probe.CachedAIProviderValidation(binding.AIProviderID, binding.Revision, envVersion); ok && entry.Models != nil {
				role.ModelID = entry.Models.CurrentModelId
			}
		}
	}

	if prompt == "" {
		prompt = content
	} else if content != "" {
		prompt += "\n\n" + content
	}
	return (textgen.Generator{}).Generate(ctx, role, resolved.Bin, prompt, h.settingsService.GetACPEnvVars(role.AIProviderID))
}
