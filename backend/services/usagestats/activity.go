package usagestats

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Daily queries include both dates. Hourly queries use [From, To).
type ActivityQuery struct {
	From, To              time.Time
	AgentID, AIProviderID string
	Hourly                bool
}

type ActivityReport struct {
	UsageReport      `json:"-"`
	Hourly           bool                `json:"hourly"`
	Totals           SectionTotals       `json:"totals"`
	AIProviderTokens map[string]int      `json:"aiProviderTokens"`
	Sessions         int                 `json:"sessions,omitempty"`
	Periods          []ActivityPeriod    `json:"periods"`
	Partial          bool                `json:"partial,omitempty"`
	DetailedTurns    int                 `json:"detailedTurns"`
	Agents           map[string]string   `json:"-"`
	AIProviderIDs    map[string]struct{} `json:"-"`
	AttributionError string              `json:"-"`
}

type ActivityPeriod struct {
	StartAt          int64                    `json:"startAt"`
	Date             string                   `json:"date"`
	Totals           SectionTotals            `json:"totals"`
	Models           map[string]SectionTotals `json:"models,omitempty"`
	AIProviderTokens map[string]int           `json:"aiProviderTokens,omitempty"`
	Agents           []AgentAggregate         `json:"agents,omitempty"`
	Tools            []ToolAggregate          `json:"tools,omitempty"`
	Partial          bool                     `json:"partial,omitempty"`
	DetailedTurns    int                      `json:"detailedTurns"`
}

type activityBucket struct {
	totals           SectionTotals
	agents           map[string]*activityAgent
	models           map[string]*SectionTotals
	tools            map[string]*ToolAggregate
	aiProviderTokens map[string]int
	sessions         map[string]struct{}
	detailed         int
	partial          bool
}

type activityAgent struct {
	name string
	date string
	SectionTotals
}

func newActivityBucket() *activityBucket {
	return &activityBucket{
		agents: make(map[string]*activityAgent),
		models: make(map[string]*SectionTotals), tools: make(map[string]*ToolAggregate),
		aiProviderTokens: make(map[string]int), sessions: make(map[string]struct{}),
	}
}

func (b *activityBucket) addDay(id, name, date string, day *DayBucket, attributedAIProvider string, attributed map[string]int, detailed int, partial bool) {
	addSection(&b.totals, &day.SectionTotals)
	agent := b.agents[id]
	if agent == nil {
		agent = &activityAgent{}
		b.agents[id] = agent
	}
	if name != "" && date >= agent.date {
		agent.name, agent.date = name, date
	}
	addSection(&agent.SectionTotals, &day.SectionTotals)
	accumulateModelsFromDay(b.models, day)
	accumulateToolsFromDay(b.tools, day)
	b.detailed += detailed
	b.partial = b.partial || partial

	var assigned int
	for _, entry := range day.Usage {
		if entry.SessionID != "" {
			b.sessions[entry.SessionID] = struct{}{}
		}
		if entry.AIProviderID != "" {
			b.aiProviderTokens[entry.AIProviderID] += entry.Tokens
			assigned += entry.Tokens
		}
	}
	for _, tokens := range attributed {
		b.aiProviderTokens[attributedAIProvider] += tokens
		assigned += tokens
	}
	if remainder := day.Tokens.Total - assigned; remainder > 0 {
		b.aiProviderTokens[""] += remainder
	}
}

func (b *activityBucket) agentRows() []AgentAggregate {
	// Use the latest name for each ID before matching historical aliases.
	// A rename must not count the same agent twice across the range.
	grouped := make(map[string]*agentAccumulator, len(b.agents))
	for id, agent := range b.agents {
		accumulateAgent(grouped, id, agent.name, &agent.SectionTotals)
	}
	return sortedAgentAggregates(grouped)
}

func (b *activityBucket) period(at time.Time, partial bool) ActivityPeriod {
	models := make(map[string]SectionTotals, len(b.models))
	for id, row := range b.models {
		models[id] = *row
	}
	return ActivityPeriod{
		StartAt: at.UnixMilli(), Date: dayKey(at), Totals: b.totals, Models: models,
		AIProviderTokens: b.aiProviderTokens, Agents: b.agentRows(),
		Tools: sortedToolAggregates(b.tools), Partial: partial || b.partial, DetailedTurns: b.detailed,
	}
}

func (s *service) GetActivity(ctx context.Context, query ActivityQuery) (ActivityReport, error) {
	out := ActivityReport{
		Hourly: query.Hourly, Agents: make(map[string]string), AIProviderIDs: make(map[string]struct{}),
		Periods: []ActivityPeriod{},
	}
	last := query.To
	if query.Hourly {
		last = last.Add(-time.Millisecond)
	}
	from, to, err := s.normalizeRange(query.From, last)
	out.From, out.To = dayKeyOrEmpty(from), dayKeyOrEmpty(to)
	if err != nil {
		return out, err
	}
	var legacy legacyUsageAttribution
	if !query.Hourly {
		legacy, err = readLegacyUsageAttribution()
		if err != nil {
			out.AttributionError = err.Error()
		}
	}
	total := newActivityBucket()
	periods := make(map[int64]*activityBucket)
	missingDates := make(map[string]bool)
	agentNameDates := make(map[string]string)
	resolvedNames := make(map[string]string)
	var readErr error
	for _, key := range listMonthKeysInRange(from, to) {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		month, err := s.store.loadMonthSnapshot(ctx, key)
		if err != nil {
			readErr = errors.Join(readErr, fmt.Errorf("load usage stats month %s: %w", key, err))
			continue
		}
		for id, days := range month.Agents {
			for date, day := range days {
				if day == nil || date < out.From || date > out.To {
					continue
				}
				name := strings.TrimSpace(day.AgentName)
				if name == "" && s.agentName != nil {
					if _, ok := resolvedNames[id]; !ok {
						resolvedNames[id] = strings.TrimSpace(s.agentName(id))
					}
					name = resolvedNames[id]
				}
				if out.Agents[id] == "" || name != "" && date >= agentNameDates[id] {
					out.Agents[id] = name
					agentNameDates[id] = date
				}
				if query.AgentID != "" && query.AgentID != id {
					continue
				}
				if err := ctx.Err(); err != nil {
					return out, err
				}
				start, err := time.ParseInLocation(time.DateOnly, date, from.Location())
				if err != nil {
					continue
				}
				attributed := legacy.dailyTokens(id, date, day)
				if len(attributed) > 0 {
					out.AIProviderIDs[legacy.AIProviderID] = struct{}{}
				}
				for _, entry := range day.Usage {
					if entry.AIProviderID != "" && query.includes(entry) {
						out.AIProviderIDs[entry.AIProviderID] = struct{}{}
					}
				}
				add := func(at int64, selected *DayBucket, attributed map[string]int, detailed int, partial bool) {
					bucket := periods[at]
					if bucket == nil {
						bucket = newActivityBucket()
						periods[at] = bucket
					}
					bucket.addDay(id, name, date, selected, legacy.AIProviderID, attributed, detailed, partial)
					total.addDay(id, name, date, selected, legacy.AIProviderID, attributed, detailed, partial)
				}
				if !query.Hourly && query.AIProviderID == "" {
					add(start.UnixMilli(), day, attributed, day.TurnCount, false)
					continue
				}
				if day.TurnCount > len(day.Usage) {
					missingDates[date] = true
				}
				for at, selected := range selectActivity(day, start.UnixMilli(), query, legacy, attributed) {
					add(at, &selected.day, nil, selected.detailed, selected.partial)
				}
			}
		}
	}

	out.Totals, out.AIProviderTokens, out.Sessions = total.totals, total.aiProviderTokens, len(total.sessions)
	out.ByAgent = total.agentRows()
	out.ByModel = sortedModelAggregates(total.models)
	out.ByTool = sortedToolAggregates(total.tools)
	out.Partial, out.DetailedTurns = total.partial || len(missingDates) > 0, total.detailed
	if query.Hourly {
		from = query.From.Truncate(time.Hour).In(from.Location())
		to = last.Truncate(time.Hour).In(to.Location())
	}
	for at := from; !at.After(to); {
		partial := missingDates[dayKey(at)]
		if bucket := periods[at.UnixMilli()]; bucket != nil {
			out.Periods = append(out.Periods, bucket.period(at, partial))
		} else {
			out.Periods = append(out.Periods, ActivityPeriod{StartAt: at.UnixMilli(), Date: dayKey(at), Partial: partial})
		}
		if query.Hourly {
			at = at.Add(time.Hour)
		} else {
			at = at.AddDate(0, 0, 1)
		}
	}
	return out, readErr
}

func (q ActivityQuery) includes(entry turnUsage) bool {
	return !q.Hourly || entry.FinishedAtMs >= q.From.UnixMilli() && entry.FinishedAtMs < q.To.UnixMilli()
}

type selectedActivity struct {
	day      DayBucket
	detailed int
	partial  bool
}

func selectActivity(day *DayBucket, start int64, query ActivityQuery, legacy legacyUsageAttribution, attributed map[string]int) map[int64]*selectedActivity {
	result := make(map[int64]*selectedActivity)
	bucketFor := func(at int64) *selectedActivity {
		if result[at] == nil {
			result[at] = &selectedActivity{day: DayBucket{Models: make(map[string]*ModelBucket)}}
		}
		return result[at]
	}
	for _, entry := range day.Usage {
		if !query.includes(entry) || query.AIProviderID != "" && entry.AIProviderID != query.AIProviderID {
			continue
		}
		at := start
		if query.Hourly {
			at = time.UnixMilli(entry.FinishedAtMs).Truncate(time.Hour).UnixMilli()
		}
		bucketFor(at).add(entry)
	}
	if !query.Hourly && query.AIProviderID == legacy.AIProviderID {
		for model, tokens := range attributed {
			bucketFor(start).add(turnUsage{
				AIProviderID: legacy.AIProviderID, ModelID: model, Tokens: tokens,
				Breakdown: legacyModelBreakdown(day.Models[model], tokens),
			})
		}
	}
	return result
}

func (b *selectedActivity) add(entry turnUsage) {
	var totals SectionTotals
	if entry.Activity != nil {
		totals = entry.Activity.SectionTotals
		mergeToolsInto(&b.day.Tools, entry.Activity.Tools)
		b.detailed += totals.TurnCount
	} else {
		b.partial = true
		totals = legacyActivityTotals(entry)
	}
	b.day.Usage = append(b.day.Usage, entry)
	addSection(&b.day.SectionTotals, &totals)
	if entry.ModelID != "" {
		model := b.day.Models[entry.ModelID]
		if model == nil {
			model = &ModelBucket{}
			b.day.Models[entry.ModelID] = model
		}
		addSection(&model.SectionTotals, &totals)
	}
}

// Old accounting entries retain Token and Turn totals and, where available,
// provider input and output. A historical attribution without a matching Turn
// can contribute only the saved Token usage.
func legacyActivityTotals(entry turnUsage) SectionTotals {
	var totals SectionTotals
	if entry.FinishedAtMs > 0 {
		totals.TurnCount = 1
	}
	totals.Tokens.Total = entry.Tokens
	var breakdown UsageBreakdown
	if entry.Breakdown != nil {
		breakdown = *entry.Breakdown
	} else {
		for _, model := range entry.Models {
			breakdown.add(model.Breakdown)
		}
	}
	reported := breakdown.total()
	if reported > 0 && reported <= entry.Tokens {
		totals.Tokens.Reported = reported
		totals.Tokens.Input = reported - breakdown.Output
		totals.Tokens.Output = breakdown.Output
		totals.Tokens.CachedRead = breakdown.CacheRead
		totals.Tokens.CachedWrite = breakdown.CacheWrite
		if reported == entry.Tokens {
			totals.Tokens.ReportedTurns = totals.TurnCount
		}
	}
	return totals
}
