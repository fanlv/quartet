package usagestats

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"
)

type UsageBreakdown struct {
	Input      int `json:"input"`
	CacheRead  int `json:"cacheRead"`
	CacheWrite int `json:"cacheWrite"`
	Output     int `json:"output"`
}

func (b UsageBreakdown) total() int {
	return saturatingTokenSum(saturatingTokenSum(b.Input, b.Output), saturatingTokenSum(b.CacheRead, b.CacheWrite))
}

func (b *UsageBreakdown) add(other UsageBreakdown) {
	b.Input = saturatingTokenSum(b.Input, other.Input)
	b.CacheRead = saturatingTokenSum(b.CacheRead, other.CacheRead)
	b.CacheWrite = saturatingTokenSum(b.CacheWrite, other.CacheWrite)
	b.Output = saturatingTokenSum(b.Output, other.Output)
}

// ACP adapters can report input inclusive or exclusive of cache, and can
// include reasoning in output or report it as a separate channel. Require
// the billable channels to reconcile with the provider total before pricing.
func normalizeUsageBreakdown(u ProviderTokenUsage) UsageBreakdown {
	cache := saturatingTokenSum(u.CachedRead, u.CachedWrite)
	cachedOutput := saturatingTokenSum(cache, u.Output)
	b := UsageBreakdown{Input: u.Input, CacheRead: u.CachedRead, CacheWrite: u.CachedWrite, Output: u.Output}
	switch {
	case u.Total == saturatingTokenSum(u.Input, cachedOutput):
	case u.Total == saturatingTokenSum(u.Input, u.Output) && u.Input >= cache:
		b.Input -= cache
	case u.Total == saturatingTokenSum(saturatingTokenSum(u.Input, cachedOutput), u.Reasoning):
		b.Output = saturatingTokenSum(u.Output, u.Reasoning)
	case u.Total == saturatingTokenSum(saturatingTokenSum(u.Input, u.Output), u.Reasoning) && u.Input >= cache:
		b.Input -= cache
		b.Output = saturatingTokenSum(u.Output, u.Reasoning)
	default:
		return UsageBreakdown{}
	}
	return b
}

type UsageCost struct {
	Total        float64  `json:"total"`
	Input        float64  `json:"input"`
	CacheRead    float64  `json:"cacheRead"`
	CacheWrite   float64  `json:"cacheWrite"`
	Output       float64  `json:"output"`
	CacheSavings *float64 `json:"cacheSavings,omitempty"`
	PricedTokens int      `json:"pricedTokens"`
}

type UsageTotals struct {
	Tokens    int             `json:"tokens"`
	Sessions  int             `json:"sessions,omitempty"`
	Breakdown *UsageBreakdown `json:"breakdown,omitempty"`
	Cost      *UsageCost      `json:"cost,omitempty"`
}

type UsageModel struct {
	AIProviderID string `json:"aiProviderId"`
	ModelID      string `json:"modelId"`
	UsageTotals
}

type UsagePeriod struct {
	StartAt     int64                  `json:"startAt"`
	Date        string                 `json:"date"`
	AIProviders map[string]UsageTotals `json:"aiProviders,omitempty"`
	UsageTotals
}

type UsageDashboard struct {
	From         string                 `json:"-"`
	To           string                 `json:"-"`
	Hourly       bool                   `json:"hourly"`
	Totals       UsageTotals            `json:"totals"`
	AIProviders  map[string]UsageTotals `json:"aiProviders"`
	Models       []UsageModel           `json:"models"`
	Periods      []UsagePeriod          `json:"periods"`
	PricingError string                 `json:"pricingError,omitempty"`
	Workspaces   map[string]string      `json:"-"`
}

type usageBucket struct {
	UsageTotals
	sessions map[string]struct{}
}

func (b *usageBucket) add(entry turnUsage, cost *UsageCost) {
	b.Tokens = saturatingTokenSum(b.Tokens, entry.Tokens)
	if entry.SessionID != "" {
		if b.sessions == nil {
			b.sessions = make(map[string]struct{})
		}
		b.sessions[entry.SessionID] = struct{}{}
		b.Sessions = len(b.sessions)
	}
	if entry.Breakdown != nil {
		if b.Breakdown == nil {
			b.Breakdown = new(UsageBreakdown)
		}
		b.Breakdown.add(*entry.Breakdown)
	}
	if cost != nil {
		if b.Cost == nil {
			b.Cost = new(UsageCost)
		}
		b.Cost.Total += cost.Total
		b.Cost.Input += cost.Input
		b.Cost.CacheRead += cost.CacheRead
		b.Cost.CacheWrite += cost.CacheWrite
		b.Cost.Output += cost.Output
		if cost.CacheSavings != nil {
			if b.Cost.CacheSavings == nil {
				b.Cost.CacheSavings = new(float64)
			}
			*b.Cost.CacheSavings += *cost.CacheSavings
		}
		b.Cost.PricedTokens = saturatingTokenSum(b.Cost.PricedTokens, cost.PricedTokens)
	}
}

type usagePeriodBucket struct {
	usageBucket
	aiProviders map[string]*usageBucket
}

type usageModelKey struct {
	aiProvider string
	model      string
}

func bucketFor[K comparable](buckets map[K]*usageBucket, key K) *usageBucket {
	if buckets[key] == nil {
		buckets[key] = new(usageBucket)
	}
	return buckets[key]
}

func (s *service) GetDashboard(ctx context.Context, from, to time.Time, workspaceID string, pastDay bool) (UsageDashboard, error) {
	now := s.nowFn()
	cutoff := now.Add(-24 * time.Hour)
	if pastDay {
		from, to = cutoff, now
	}
	from, to, err := s.normalizeRange(from, to)
	out := UsageDashboard{
		From: dayKeyOrEmpty(from), To: dayKeyOrEmpty(to), Hourly: pastDay,
		AIProviders: make(map[string]UsageTotals), Models: []UsageModel{}, Periods: []UsagePeriod{},
		Workspaces: make(map[string]string),
	}
	if err != nil {
		return out, err
	}

	var total usageBucket
	aiProviders := make(map[string]*usageBucket)
	models := make(map[usageModelKey]*usageBucket)
	periods := make(map[int64]*usagePeriodBucket)
	var rates modelRates
	var loadedRates bool
	var legacy legacyUsageAttribution
	var readErr error
	if !pastDay {
		legacy, readErr = readLegacyUsageAttribution()
	}
	add := func(at int64, entry turnUsage, reportedUSD float64) {
		var cost *UsageCost
		if entry.Breakdown != nil {
			if !loadedRates && entry.ModelID != "" {
				var pricingErr error
				rates, pricingErr = s.pricing.load(ctx)
				loadedRates = true
				if pricingErr != nil {
					out.PricingError = pricingErr.Error()
				}
			}
			cost = rates.price(entry.AIProviderID, entry.ModelID, *entry.Breakdown, reportedUSD)
		}
		total.add(entry, cost)
		bucketFor(aiProviders, entry.AIProviderID).add(entry, cost)
		bucketFor(models, usageModelKey{entry.AIProviderID, entry.ModelID}).add(entry, cost)
		p := periods[at]
		if p == nil {
			p = &usagePeriodBucket{aiProviders: make(map[string]*usageBucket)}
			periods[at] = p
		}
		p.add(entry, cost)
		bucketFor(p.aiProviders, entry.AIProviderID).add(entry, cost)
	}
	collect := func(at int64, entry turnUsage) {
		if len(entry.Models) == 0 {
			add(at, entry, 0)
			return
		}
		remaining := entry.Tokens
		for _, model := range entry.Models {
			tokens := model.Breakdown.total()
			part := turnUsage{
				SessionID: entry.SessionID, AIProviderID: entry.AIProviderID, ModelID: model.ModelID,
				Tokens: tokens, Breakdown: &model.Breakdown,
			}
			remaining -= tokens
			add(at, part, model.CostUSD)
		}
		if remaining > 0 {
			entry.Tokens = remaining
			add(at, entry, 0)
		}
	}
	workspaceNameDates := make(map[string]string)

	for _, key := range listMonthKeysInRange(from, to) {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		mf, err := s.store.loadMonthSnapshot(ctx, key)
		if err != nil {
			readErr = errors.Join(readErr, fmt.Errorf("load usage stats month %s: %w", key, err))
			continue
		}
		for id, days := range mf.Workspaces {
			for date, day := range days {
				if day == nil || date < out.From || date > out.To {
					continue
				}
				if _, loaded := out.Workspaces[id]; !loaded {
					out.Workspaces[id] = ""
				}
				if day.WorkspaceName != "" && date >= workspaceNameDates[id] {
					out.Workspaces[id] = day.WorkspaceName
					workspaceNameDates[id] = date
				}
				if workspaceID != "" && workspaceID != id {
					continue
				}
				start, err := time.ParseInLocation(time.DateOnly, date, now.Location())
				if err != nil {
					continue
				}
				dayStart := start.UnixMilli()
				for _, entry := range day.Usage {
					if entry.AIProviderID == "" || entry.SessionID == "" {
						continue
					}
					at := dayStart
					if pastDay {
						finished := time.UnixMilli(entry.FinishedAtMs)
						if finished.Before(cutoff) || finished.After(now) {
							continue
						}
						at = finished.Truncate(time.Hour).UnixMilli()
					}
					collect(at, entry)
				}
				for modelID, tokens := range legacy.dailyTokens(id, date, day) {
					add(dayStart, turnUsage{
						AIProviderID: legacy.AIProviderID, ModelID: modelID, Tokens: tokens,
						Breakdown: legacyModelBreakdown(day.Models[modelID], tokens),
					}, 0)
				}
			}
		}
	}
	out.Totals = total.UsageTotals
	for key, bucket := range aiProviders {
		out.AIProviders[key] = bucket.UsageTotals
	}
	for key, bucket := range models {
		out.Models = append(out.Models, UsageModel{AIProviderID: key.aiProvider, ModelID: key.model, UsageTotals: bucket.UsageTotals})
	}
	sort.Slice(out.Models, func(i, j int) bool {
		a, b := out.Models[i], out.Models[j]
		if a.Tokens != b.Tokens {
			return a.Tokens > b.Tokens
		}
		if a.ModelID != b.ModelID {
			return a.ModelID < b.ModelID
		}
		return a.AIProviderID < b.AIProviderID
	})
	if pastDay {
		from, to = cutoff.Truncate(time.Hour), now.Truncate(time.Hour)
	}
	for at := from; !at.After(to); {
		period := UsagePeriod{StartAt: at.UnixMilli(), Date: dayKey(at)}
		if bucket := periods[period.StartAt]; bucket != nil {
			period.UsageTotals = bucket.UsageTotals
			period.AIProviders = make(map[string]UsageTotals, len(bucket.aiProviders))
			for key, aiProvider := range bucket.aiProviders {
				period.AIProviders[key] = aiProvider.UsageTotals
			}
		}
		out.Periods = append(out.Periods, period)
		if pastDay {
			at = at.Add(time.Hour)
		} else {
			at = at.AddDate(0, 0, 1)
		}
	}
	return out, readErr
}
