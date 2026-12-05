package graph

import (
	"context"
	"fmt"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/model"
)

// buildSnapshotContent freezes the referenced AI Provider/model config content of a
// GraphConfig so a GraphRun can replay immune to later global config edits
// (§4 GraphRun 启动保存基线快照). It walks the AI 提供商-class nodes (Prompt and
// Clarify) and captures:
//
//   - ModelSnapshots: keyed by the node's string ModelID, the model's display
//     form (the ACP model identifier itself). Deduplicated across nodes
//     sharing a model.
//   - AIProviderSnapshots: keyed by node ID, the node's AIProviderType/ModelID/ACPMode/
//     ACPThoughtLevel.
//
// A missing model never blocks run start — the snapshot degrades to whatever
// resolved, and the gap is logged. src may be nil (no snapshot capture), in
// which case both maps come back nil.
func buildSnapshotContent(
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
	var releases []func()
	releaseAll := func() {
		for index := len(releases) - 1; index >= 0; index-- {
			if releases[index] != nil {
				releases[index]()
			}
		}
	}
	for _, n := range cfg.Nodes {
		if !isAIProvider(n.Type) {
			continue
		}
		if n.Config.SessionStrategy == model.GraphSessionStrategyInherit {
			// An inherited node executes against the upstream session's existing
			// AI Provider binding. Its own hidden AI Provider/model fields are irrelevant and
			// must not be resolved into a new runtime snapshot.
			continue
		}
		snapshot := model.GraphAIProviderSnapshot{
			AIProviderType:  n.Config.AIProviderType,
			ModelID:         n.Config.ModelID,
			ACPMode:         n.Config.ACPMode,
			ACPThoughtLevel: n.Config.ACPThoughtLevel,
		}
		if inherited, ok := inheritedAIProviders[n.ID]; ok {
			inherited.AIProviderType = n.Config.AIProviderType
			inherited.ModelID = n.Config.ModelID
			inherited.ACPMode = n.Config.ACPMode
			inherited.ACPThoughtLevel = n.Config.ACPThoughtLevel
			snapshot = inherited
		} else if resolver, ok := src.(AIProviderSnapshotLeaseResolver); ok {
			resolved, release, err := resolver.ResolveAIProviderSnapshotWithLease(ctx, n.Config.AIProviderType)
			if err != nil {
				releaseAll()
				return nil, nil, func() {}, fmt.Errorf(
					"Graph node %q AI Provider %q is unavailable: %w",
					n.ID,
					n.Config.AIProviderType,
					err,
				)
			}
			releases = append(releases, release)
			resolved.AIProviderType = n.Config.AIProviderType
			resolved.ModelID = n.Config.ModelID
			resolved.ACPMode = n.Config.ACPMode
			resolved.ACPThoughtLevel = n.Config.ACPThoughtLevel
			snapshot = resolved
		} else if resolver, ok := src.(AIProviderSnapshotResolver); ok {
			resolved, err := resolver.ResolveAIProviderSnapshot(ctx, n.Config.AIProviderType)
			if err != nil {
				releaseAll()
				return nil, nil, func() {}, fmt.Errorf(
					"Graph node %q AI Provider %q is unavailable: %w",
					n.ID,
					n.Config.AIProviderType,
					err,
				)
			}
			resolved.AIProviderType = n.Config.AIProviderType
			resolved.ModelID = n.Config.ModelID
			resolved.ACPMode = n.Config.ACPMode
			resolved.ACPThoughtLevel = n.Config.ACPThoughtLevel
			snapshot = resolved
		}
		aiProviders[n.ID] = snapshot
		if n.Config.ModelID == "" {
			continue
		}
		if _, ok := models[n.Config.ModelID]; ok {
			continue
		}
		inst, ok := src.ResolveModelSnapshot(ctx, n.Config.ModelID)
		if !ok {
			logger.Warnf(ctx, "[graph] model %q referenced by node %q did not resolve (degraded snapshot)", n.Config.ModelID, n.ID)
			continue
		}
		models[n.Config.ModelID] = inst
	}

	if len(models) == 0 {
		models = nil
	}
	if len(aiProviders) == 0 {
		aiProviders = nil
	}
	return models, aiProviders, releaseAll, nil
}
