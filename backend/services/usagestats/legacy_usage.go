package usagestats

import (
	"errors"
	"fmt"
	"github.com/fanlv/quartet/backend/types/model"
	"os"
	"path/filepath"
	"strings"

	typepath "github.com/fanlv/quartet/backend/types/path"
)

type legacyUsageAttribution struct {
	AIProviderID string                               `json:"aiProviderId"`
	Workspaces   map[string]map[string]map[string]int `json:"workspaces"` // workspace, date, model
}

func readLegacyUsageAttribution() (legacyUsageAttribution, error) {
	var attribution legacyUsageAttribution
	dir, err := typepath.UsageStatsDir()
	if err != nil {
		return attribution, err
	}
	path := filepath.Join(dir, "legacy-ai-provider-attribution.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return attribution, nil
	}
	if err != nil {
		return attribution, err
	}
	if err := model.UnmarshalProviderJSON(data, &attribution); err != nil {
		return legacyUsageAttribution{}, fmt.Errorf("decode %s: %w", path, err)
	}
	if strings.TrimSpace(attribution.AIProviderID) == "" {
		return legacyUsageAttribution{}, fmt.Errorf("%s: missing aiProviderId", path)
	}
	return attribution, nil
}

// dailyTokens limits the saved attribution to the remaining historical totals.
// The per-turn usage is already included in both the day and model totals.
func (a legacyUsageAttribution) dailyTokens(workspaceID, date string, day *DayBucket) map[string]int {
	assigned := a.Workspaces[workspaceID][date]
	if len(assigned) == 0 {
		return nil
	}

	var recorded int
	recordedByModel := make(map[string]int)
	for _, entry := range day.Usage {
		recorded = saturatingTokenSum(recorded, entry.Tokens)
		recordedByModel[entry.ModelID] = saturatingTokenSum(recordedByModel[entry.ModelID], entry.Tokens)
	}
	remaining := max(0, day.Tokens.Total-recorded)
	byModel := make(map[string]int, len(assigned))
	for modelID, model := range day.Models {
		if modelID == "" || model == nil {
			continue
		}
		tokens := max(0, model.Tokens.Total-recordedByModel[modelID])
		if tokens > remaining {
			return nil
		}
		remaining -= tokens
		if count := min(assigned[modelID], tokens); count > 0 {
			byModel[modelID] = count
		}
	}
	if count := min(assigned[""], remaining); count > 0 {
		byModel[""] = count
	}
	return byModel
}

// A complete historical model bucket retains the provider's token channels.
// Mixed buckets lack a separate provider breakdown for the attributed part.
func legacyModelBreakdown(model *ModelBucket, attributedTokens int) *UsageBreakdown {
	if model == nil {
		return nil
	}
	tokens := model.Tokens
	if tokens.Total != attributedTokens || tokens.Reported <= 0 || tokens.Reported > attributedTokens {
		return nil
	}
	breakdown := normalizeUsageBreakdown(ProviderTokenUsage{
		Total: tokens.Reported, Input: tokens.Input, Output: tokens.Output,
		CachedRead: tokens.CachedRead, CachedWrite: tokens.CachedWrite, Reasoning: tokens.Reasoning,
	})
	if breakdown.total() != tokens.Reported {
		return nil
	}
	return &breakdown
}
