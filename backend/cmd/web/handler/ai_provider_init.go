package handler

import (
	"context"
	"fmt"

	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

// createSession creates a new AI Provider session used by the Job runner.
func (h *Handler) createSession(ctx context.Context, modelID string, aiProviderType, workdir, wsID, jobID string) (*model.Session, error) {
	return h.createSessionWithBinding(ctx, modelID, aiProviderType, workdir, wsID, jobID, nil)
}

func (h *Handler) createSessionWithBinding(
	ctx context.Context,
	modelID string,
	aiProviderType string,
	workdir string,
	wsID string,
	jobID string,
	pinned *model.AIProviderRuntimeBinding,
) (*model.Session, error) {
	ss, err := h.getOrCreateSessionService(wsID, jobID)
	if err != nil {
		return nil, fmt.Errorf("get session service for job %s: %w", jobID, err)
	}

	binding := pinned
	if binding == nil && aiProviderType != "" && aiProviderType != shellSessionType {
		resolved, found, resolveErr := h.aiProviderCatalog.Resolve(ctx, aiProviderType)
		if resolveErr != nil {
			return nil, fmt.Errorf("resolve AI Provider %q for new session failed: %w", aiProviderType, resolveErr)
		}
		if !found {
			return nil, fmt.Errorf("resolve AI Provider %q for new session failed: AI Provider does not exist", aiProviderType)
		}
		if resolved.Deprecated || resolved.Lifecycle != model.AIProviderLifecycleActive {
			return nil, fmt.Errorf(
				"AIProviderID %q cannot create a session: deprecated=%t lifecycle=%s",
				resolved.AIProviderID,
				resolved.Deprecated,
				resolved.Lifecycle,
			)
		}
		binding = &model.AIProviderRuntimeBinding{
			AIProviderID: resolved.AIProviderID,
			Revision:     resolved.Revision,
			RuntimeKey:   resolved.RuntimeKey,
			Definition:   resolved.Definition,
		}
		installed := (aiproviderinstall.Checker{}).Check(aiproviderinstall.Definition{
			Bin:        binding.Definition.Bin,
			ACPProgram: binding.Definition.ACPProgram,
		})
		if !installed.Installed {
			return nil, fmt.Errorf(
				"AIProviderID %q revision %q cannot create a session: %s",
				binding.AIProviderID,
				binding.Revision,
				installed.Error,
			)
		}
		validation, matched := probe.CachedAIProviderValidation(
			binding.AIProviderID,
			binding.Revision,
			h.settingsService.GetACPEnvVersion(binding.AIProviderID),
		)
		if !matched || !validation.Success {
			return nil, fmt.Errorf(
				"AIProviderID %q revision %q cannot create a session: availability=%s error=%s",
				binding.AIProviderID,
				binding.Revision,
				map[bool]string{true: "unavailable", false: "pending_validation"}[matched],
				validation.Error,
			)
		}
	}
	if binding != nil {
		if err := registerAIProviderRuntimeBinding(*binding); err != nil {
			return nil, err
		}
	}
	s, err := ss.New(modelID, aiProviderType, workdir, binding)
	if err != nil {
		return nil, fmt.Errorf("create session: %w", err)
	}
	if err := ss.SetInitFields(s.ID, jobID, wsID); err != nil {
		return nil, fmt.Errorf("save session: %w", err)
	}
	return s, nil
}
