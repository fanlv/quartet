package graph

import (
	"context"
	"fmt"
	"strings"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/model"
)

// buildSnapshotContent freezes the session settings for each Prompt or Clarify
// that opens a new session. Resumes use the same Agent defaults and provider
// revision when the Agent or provider is later edited.
func (s *serviceImpl) buildSnapshotContent(
	ctx context.Context,
	cfg model.GraphConfig,
	src Runner,
	inheritedAIProviders map[string]model.GraphAIProviderSnapshot,
) (map[string]string, map[string]model.GraphAIProviderSnapshot, func(), error) {
	if src == nil {
		return nil, nil, func() {}, nil
	}

	models := map[string]string{}
	aiProviders := map[string]model.GraphAIProviderSnapshot{}
	agents := map[string]model.AgentConfig{}
	var releases []func()
	releaseAll := func() {
		for index := len(releases) - 1; index >= 0; index-- {
			releases[index]()
		}
	}
	for _, node := range cfg.Nodes {
		if !isAIProvider(node.Type) || node.Config.SessionStrategy == model.GraphSessionStrategyInherit {
			continue
		}
		snapshot, inherited := inheritedAIProviders[node.ID]
		if id := strings.TrimSpace(node.Config.AgentID); id == "" {
			snapshot.AIProviderType = node.Config.AIProviderType
			snapshot.ModelID = node.Config.ModelID
			snapshot.ACPMode = node.Config.ACPMode
			snapshot.ACPThoughtLevel = node.Config.ACPThoughtLevel
		} else if !inherited {
			config, ok := agents[id]
			if !ok {
				var err error
				config, err = s.nodeAgent(id)
				if err != nil {
					releaseAll()
					return nil, nil, func() {}, fmt.Errorf("Graph node %q: %w", node.ID, err)
				}
				if _, err := s.agents.Instructions(config.ID, config.InstructionsAsset); err != nil {
					releaseAll()
					return nil, nil, func() {}, fmt.Errorf("Graph node %q cannot load Agent %q instructions: %w", node.ID, config.Name, err)
				}
				agents[id] = config
			}
			snapshot.AgentID = config.ID
			snapshot.AgentInstructionsAsset = config.InstructionsAsset
			snapshot.AIProviderType = config.DefaultAIProvider
			snapshot.ModelID = config.DefaultModel
			snapshot.ACPThoughtLevel = config.DefaultThoughtLevel
		}
		if !inherited {
			resolved, release, err := resolveGraphAIProviderSnapshot(ctx, src, snapshot.AIProviderType)
			if err != nil {
				releaseAll()
				return nil, nil, func() {}, fmt.Errorf("Graph node %q AI Provider %q is unavailable: %w", node.ID, snapshot.AIProviderType, err)
			}
			if release != nil {
				releases = append(releases, release)
			}
			snapshot.AIProviderID = resolved.AIProviderID
			snapshot.Revision = resolved.Revision
			snapshot.RuntimeKey = resolved.RuntimeKey
			snapshot.Definition = resolved.Definition
		}
		aiProviders[node.ID] = snapshot
		if snapshot.ModelID == "" {
			continue
		}
		if _, ok := models[snapshot.ModelID]; ok {
			continue
		}
		display, ok := src.ResolveModelSnapshot(ctx, snapshot.ModelID)
		if !ok {
			logger.Warnf(ctx, "[graph] model %q referenced by node %q did not resolve (degraded snapshot)", snapshot.ModelID, node.ID)
			continue
		}
		models[snapshot.ModelID] = display
	}

	if len(models) == 0 {
		models = nil
	}
	if len(aiProviders) == 0 {
		aiProviders = nil
	}
	return models, aiProviders, releaseAll, nil
}

func resolveGraphAIProviderSnapshot(ctx context.Context, src Runner, provider string) (model.GraphAIProviderSnapshot, func(), error) {
	if resolver, ok := src.(AIProviderSnapshotLeaseResolver); ok {
		return resolver.ResolveAIProviderSnapshotWithLease(ctx, provider)
	}
	if resolver, ok := src.(AIProviderSnapshotResolver); ok {
		snapshot, err := resolver.ResolveAIProviderSnapshot(ctx, provider)
		return snapshot, nil, err
	}
	return model.GraphAIProviderSnapshot{}, nil, nil
}
