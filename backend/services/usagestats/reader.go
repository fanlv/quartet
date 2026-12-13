package usagestats

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

type agentAccumulator struct {
	AgentName string
	AgentIDs  map[string]struct{}
	SectionTotals
}

// GetDailyTotals returns the totals (totalMs, turnCount) for the given
// agent on each requested day. Days with no data are omitted.
//
// An empty agentID aggregates across ALL agents present on disk
// for the requested days. The Job List header uses this branch when the
// "all agents" filter is active so the per-day pill still reflects
// reality instead of disappearing.
func (s *service) GetDailyTotals(agentID string, days []time.Time) (map[string]DailyTotals, error) {
	if len(days) == 0 {
		return nil, nil
	}

	// Group requested days by month so we load each month at most once.
	byMonth := map[string][]string{}
	for _, d := range days {
		mk := monthKey(d)
		byMonth[mk] = append(byMonth[mk], dayKey(d))
	}

	out := make(map[string]DailyTotals, len(days))
	var firstErr error
	for mk, dks := range byMonth {
		mf, err := s.store.loadMonthSnapshot(s.rootCtx, mk)
		if err != nil && firstErr == nil {
			firstErr = fmt.Errorf("load usage stats month %s: %w", mk, err)
		}
		if agentID != "" {
			wsDays, ok := mf.Agents[agentID]
			if !ok {
				continue
			}
			for _, dk := range dks {
				if day, ok := wsDays[dk]; ok && day != nil {
					out[dk] = DailyTotals{
						TotalMs:   day.TotalMs,
						TurnCount: day.TurnCount,
					}
				}
			}
			continue
		}
		// Cross-agent aggregation.
		for _, dk := range dks {
			var agg DailyTotals
			seen := false
			for _, wsDays := range mf.Agents {
				day, ok := wsDays[dk]
				if !ok || day == nil {
					continue
				}
				agg.TotalMs += day.TotalMs
				agg.TurnCount += day.TurnCount
				seen = true
			}
			if seen {
				out[dk] = agg
			}
		}
	}
	return out, firstErr
}

// GetUsage produces the full aggregate report across the inclusive [from, to]
// range. Either bound may be zero to mean "use the earliest/latest existing
// data" — the implementation discovers months on disk for the All Time path.
func (s *service) GetUsage(from, to time.Time) (UsageReport, error) {
	return s.getUsage(from, to, nil)
}

// GetUsageForAgents is the filtered variant used by the stats page when
// agent metadata is available. It keeps all report sections consistent by
// filtering before accumulation, so deleted agents do not leak into model,
// tool, or trend totals.
func (s *service) GetUsageForAgents(from, to time.Time, agentIDs []string) (UsageReport, error) {
	allowed := make(map[string]struct{}, len(agentIDs))
	for _, id := range agentIDs {
		if id == "" {
			continue
		}
		allowed[id] = struct{}{}
	}
	return s.getUsage(from, to, allowed)
}

func (s *service) getUsage(from, to time.Time, allowedAgents map[string]struct{}) (UsageReport, error) {
	from, to, rangeErr := s.normalizeRange(from, to)

	report := UsageReport{
		From: dayKeyOrEmpty(from),
		To:   dayKeyOrEmpty(to),
	}
	if rangeErr != nil {
		return report, rangeErr
	}
	if from.IsZero() || to.IsZero() {
		return report, nil
	}

	keys := listMonthKeysInRange(from, to)

	// Per-(ws/model/tool) accumulators.
	byWS := map[string]*agentAccumulator{}
	byModel := map[string]*SectionTotals{}
	byTool := map[string]*ToolAggregate{}
	dailyMap := map[string]*DailyAggregate{}
	resolvedAgentNames := map[string]string{}

	var firstErr error
	for _, mk := range keys {
		mf, err := s.store.loadMonthSnapshot(s.rootCtx, mk)
		if err != nil && firstErr == nil {
			firstErr = fmt.Errorf("load usage stats month %s: %w", mk, err)
		}
		for wsID, wsDays := range mf.Agents {
			if allowedAgents != nil {
				if _, ok := allowedAgents[wsID]; !ok {
					continue
				}
			}
			for dk, day := range wsDays {
				if day == nil {
					continue
				}
				if !inRange(dk, from, to) {
					continue
				}
				agentName := strings.TrimSpace(day.AgentName)
				if agentName == "" && s.agentName != nil {
					var resolved bool
					agentName, resolved = resolvedAgentNames[wsID]
					if !resolved {
						agentName = strings.TrimSpace(s.agentName(wsID))
						resolvedAgentNames[wsID] = agentName
					}
				}
				accumulateAgent(byWS, wsID, agentName, &day.SectionTotals)
				accumulateModelsFromDay(byModel, day)
				accumulateToolsFromDay(byTool, day)
				accumulateDaily(dailyMap, dk, day)
			}
		}
	}

	report.ByAgent = sortedAgentAggregates(byWS)
	report.ByModel = sortedModelAggregates(byModel)
	report.ByTool = sortedToolAggregates(byTool)
	report.Daily = sortedDailyAggregates(dailyMap)
	return report, firstErr
}

// normalizeRange resolves zero bounds. Today's date is the
// upper bound when `to` is zero; the earliest existing-on-disk month is
// the lower bound when `from` is zero. Inverted ranges (from > to) are
// rejected as caller input errors.
func (s *service) normalizeRange(from, to time.Time) (time.Time, time.Time, error) {
	now := s.nowFn()
	if to.IsZero() {
		to = now
	}
	if from.IsZero() {
		// All Time: pick the earliest month that exists either on disk or in
		// the in-process cache. Record() applies snapshots to memory before the
		// debounced flush, so using disk alone can hide freshly recorded data.
		keys, err := s.listKnownMonthKeys()
		if err != nil {
			return time.Time{}, time.Time{}, err
		}
		if len(keys) == 0 {
			from = now
		} else {
			t, err := time.ParseInLocation("2006-01", keys[0], now.Location())
			if err == nil {
				from = t
			} else {
				from = now
			}
		}
	}

	// Truncate to date precision in the local zone.
	from = time.Date(from.Year(), from.Month(), from.Day(), 0, 0, 0, 0, now.Location())
	to = time.Date(to.Year(), to.Month(), to.Day(), 0, 0, 0, 0, now.Location())
	if from.After(to) {
		return time.Time{}, time.Time{}, fmt.Errorf("from must be on or before to")
	}
	return from, to, nil
}

func (s *service) listKnownMonthKeys() ([]string, error) {
	diskKeys, err := listExistingMonthKeys()
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(diskKeys))
	for _, key := range diskKeys {
		seen[key] = struct{}{}
	}
	s.store.mu.Lock()
	for key, mf := range s.store.months {
		if _, dirty := s.store.dirty[key]; dirty || monthFileHasData(mf) {
			seen[key] = struct{}{}
		}
	}
	s.store.mu.Unlock()
	out := make([]string, 0, len(seen))
	for key := range seen {
		out = append(out, key)
	}
	sort.Strings(out)
	return out, nil
}

func monthFileHasData(mf *MonthFile) bool {
	if mf == nil {
		return false
	}
	for _, wsDays := range mf.Agents {
		for _, day := range wsDays {
			if day != nil && hasSectionValue(&day.SectionTotals) {
				return true
			}
		}
	}
	return false
}

func dayKeyOrEmpty(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return dayKey(t)
}

// inRange returns true when day-key dk is within [from, to] inclusive.
func inRange(dk string, from, to time.Time) bool {
	d, err := time.ParseInLocation("2006-01-02", dk, from.Location())
	if err != nil {
		return false
	}
	if d.Before(from) || d.After(to) {
		return false
	}
	return true
}

func accumulateAgent(dst map[string]*agentAccumulator, wsID, agentName string, src *SectionTotals) {
	agentName = strings.TrimSpace(agentName)
	key := "name:" + agentName
	if agentName == "" {
		key = "id:" + wsID
	}
	t, ok := dst[key]
	if !ok {
		t = &agentAccumulator{
			AgentName: agentName,
			AgentIDs:  make(map[string]struct{}),
		}
		dst[key] = t
	}
	t.AgentIDs[wsID] = struct{}{}
	addSection(&t.SectionTotals, src)
}

func accumulateModelsFromDay(dst map[string]*SectionTotals, day *DayBucket) {
	var modelTotal SectionTotals
	for mid, mb := range day.Models {
		if mb == nil {
			continue
		}
		addSection(&modelTotal, &mb.SectionTotals)
		t, ok := dst[mid]
		if !ok {
			t = &SectionTotals{}
			dst[mid] = t
		}
		addSection(t, &mb.SectionTotals)
	}
	residual := residualSection(&day.SectionTotals, &modelTotal)
	if hasSectionValue(&residual) {
		t, ok := dst[""]
		if !ok {
			t = &SectionTotals{}
			dst[""] = t
		}
		addSection(t, &residual)
	}
}

func accumulateToolsFromDay(dst map[string]*ToolAggregate, day *DayBucket) {
	for k, b := range day.Tools {
		if b == nil {
			continue
		}
		bucketKey := canonicalToolBucketKey(k)
		t, ok := dst[bucketKey]
		if !ok {
			t = &ToolAggregate{ToolKey: bucketKey}
			dst[bucketKey] = t
		}
		t.Count += b.Count
		t.TotalMs += b.TotalMs
	}
}

func accumulateDaily(dst map[string]*DailyAggregate, dk string, day *DayBucket) {
	d, ok := dst[dk]
	if !ok {
		d = &DailyAggregate{Date: dk}
		dst[dk] = d
	}
	addSection(&d.SectionTotals, &day.SectionTotals)
	var modelTotal SectionTotals
	if len(day.Models) > 0 {
		if d.Models == nil {
			d.Models = make(map[string]SectionTotals, len(day.Models))
		}
		for mid, mb := range day.Models {
			if mb == nil {
				continue
			}
			addSection(&modelTotal, &mb.SectionTotals)
			cur := d.Models[mid]
			addSection(&cur, &mb.SectionTotals)
			d.Models[mid] = cur
		}
	}
	residual := residualSection(&day.SectionTotals, &modelTotal)
	if hasSectionValue(&residual) {
		if d.Models == nil {
			d.Models = make(map[string]SectionTotals, 1)
		}
		cur := d.Models[""]
		addSection(&cur, &residual)
		d.Models[""] = cur
	}
}

func residualSection(total, known *SectionTotals) SectionTotals {
	if total == nil {
		return SectionTotals{}
	}
	if known == nil {
		known = &SectionTotals{}
	}
	return SectionTotals{
		TotalMs:        nonNegativeInt64(total.TotalMs - known.TotalMs),
		TurnCount:      nonNegativeInt(total.TurnCount - known.TurnCount),
		AssistantCount: nonNegativeInt(total.AssistantCount - known.AssistantCount),
		ThoughtCount:   nonNegativeInt(total.ThoughtCount - known.ThoughtCount),
		ToolCallCount:  nonNegativeInt(total.ToolCallCount - known.ToolCallCount),
		Tokens: TokenTotals{
			Total:          nonNegativeInt(total.Tokens.Total - known.Tokens.Total),
			Reported:       nonNegativeInt(total.Tokens.Reported - known.Tokens.Reported),
			Input:          nonNegativeInt(total.Tokens.Input - known.Tokens.Input),
			Output:         nonNegativeInt(total.Tokens.Output - known.Tokens.Output),
			CachedRead:     nonNegativeInt(total.Tokens.CachedRead - known.Tokens.CachedRead),
			CachedWrite:    nonNegativeInt(total.Tokens.CachedWrite - known.Tokens.CachedWrite),
			Reasoning:      nonNegativeInt(total.Tokens.Reasoning - known.Tokens.Reasoning),
			ImageEstimate:  nonNegativeInt(total.Tokens.ImageEstimate - known.Tokens.ImageEstimate),
			Estimated:      nonNegativeInt(total.Tokens.Estimated - known.Tokens.Estimated),
			ReportedTurns:  nonNegativeInt(total.Tokens.ReportedTurns - known.Tokens.ReportedTurns),
			EstimatedTurns: nonNegativeInt(total.Tokens.EstimatedTurns - known.Tokens.EstimatedTurns),
			Assistant:      nonNegativeInt(total.Tokens.Assistant - known.Tokens.Assistant),
			Thought:        nonNegativeInt(total.Tokens.Thought - known.Tokens.Thought),
			ToolCall:       nonNegativeInt(total.Tokens.ToolCall - known.Tokens.ToolCall),
		},
	}
}

func nonNegativeInt(v int) int {
	if v < 0 {
		return 0
	}
	return v
}

func nonNegativeInt64(v int64) int64 {
	if v < 0 {
		return 0
	}
	return v
}

func addSection(dst, src *SectionTotals) {
	dst.TotalMs += src.TotalMs
	dst.TurnCount += src.TurnCount
	dst.AssistantCount += src.AssistantCount
	dst.ThoughtCount += src.ThoughtCount
	dst.ToolCallCount += src.ToolCallCount
	addTokenTotals(&dst.Tokens, &src.Tokens)
}

func hasSectionValue(s *SectionTotals) bool {
	if s == nil {
		return false
	}
	return s.TotalMs > 0 || s.TurnCount > 0 || s.AssistantCount > 0 || s.ThoughtCount > 0 || s.ToolCallCount > 0 ||
		s.Tokens.Total > 0 || s.Tokens.Reported > 0 || s.Tokens.Input > 0 || s.Tokens.Output > 0 || s.Tokens.CachedRead > 0 ||
		s.Tokens.CachedWrite > 0 || s.Tokens.Reasoning > 0 || s.Tokens.ImageEstimate > 0 || s.Tokens.Estimated > 0 ||
		s.Tokens.ReportedTurns > 0 || s.Tokens.EstimatedTurns > 0 ||
		s.Tokens.Assistant > 0 || s.Tokens.Thought > 0 || s.Tokens.ToolCall > 0
}

func sortedAgentAggregates(in map[string]*agentAccumulator) []AgentAggregate {
	out := make([]AgentAggregate, 0, len(in))
	for _, v := range in {
		ids := make([]string, 0, len(v.AgentIDs))
		for id := range v.AgentIDs {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		agentID := ""
		if len(ids) > 0 {
			agentID = ids[0]
		}
		out = append(out, AgentAggregate{
			AgentID:       agentID,
			AgentName:     v.AgentName,
			AgentIDs:      ids,
			SectionTotals: v.SectionTotals,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TotalMs != out[j].TotalMs {
			return out[i].TotalMs > out[j].TotalMs
		}
		if out[i].AgentName != out[j].AgentName {
			return out[i].AgentName < out[j].AgentName
		}
		return out[i].AgentID < out[j].AgentID
	})
	return out
}

func sortedModelAggregates(in map[string]*SectionTotals) []ModelAggregate {
	out := make([]ModelAggregate, 0, len(in))
	for k, v := range in {
		out = append(out, ModelAggregate{ModelID: k, SectionTotals: *v})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TotalMs != out[j].TotalMs {
			return out[i].TotalMs > out[j].TotalMs
		}
		return out[i].ModelID < out[j].ModelID
	})
	return out
}

func sortedToolAggregates(in map[string]*ToolAggregate) []ToolAggregate {
	out := make([]ToolAggregate, 0, len(in))
	for _, v := range in {
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TotalMs != out[j].TotalMs {
			return out[i].TotalMs > out[j].TotalMs
		}
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].ToolKey < out[j].ToolKey
	})
	return out
}

func sortedDailyAggregates(in map[string]*DailyAggregate) []DailyAggregate {
	out := make([]DailyAggregate, 0, len(in))
	for _, v := range in {
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Date < out[j].Date })
	return out
}
