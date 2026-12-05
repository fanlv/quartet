package handler

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/usagestats"
	"github.com/fanlv/quartet/backend/types/model"
)

// StatsSystem returns current resource usage for the backend machine.
func (h *Handler) StatsSystem(ctx context.Context, c *app.RequestContext) {
	report, err := h.systemStats.Get(ctx)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "stats.system", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, report)
}

// statsResponse is the JSON shape returned by GET /api/v1/stats/usage.
// Mirrors usagestats.UsageReport but enriches Workspace / Model rows and
// daily model buckets with human-readable labels while keeping model ids as
// stable aggregation keys so the UI can render them directly without merging
// same-display-name models.
type statsResponse struct {
	Range       statsRange                 `json:"range"`
	ByWorkspace []statsWorkspaceRow        `json:"byWorkspace"`
	ByModel     []statsModelRow            `json:"byModel"`
	ByTool      []usagestats.ToolAggregate `json:"byTool"`
	Daily       []statsDailyRow            `json:"daily"`
	// Previous holds the equal-length preceding period's KPI totals so the
	// frontend can render period-over-period deltas on the overview cards.
	// Only populated when the caller passes compare=1 and the range is not
	// All Time (which has no meaningful "previous period").
	Previous        *statsKPITotals                        `json:"previous,omitempty"`
	Note            string                                 `json:"note"`
	Failed          bool                                   `json:"failed,omitempty"`
	Error           string                                 `json:"error,omitempty"`
	Dashboard       *usagestats.UsageDashboard             `json:"dashboard,omitempty"`
	Activity        *usagestats.ActivityReport             `json:"activity,omitempty"`
	Workspaces      []statsWorkspaceOption                 `json:"workspaces,omitempty"`
	AIProviderIDs   []string                               `json:"aiProviderIds,omitempty"`
	AIProviders     map[string]model.AIProviderDisplayInfo `json:"aiProviders,omitempty"`
	AIProviderError string                                 `json:"aiProviderError,omitempty"`
	ComparisonError string                                 `json:"comparisonError,omitempty"`
}

type statsWorkspaceOption struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// statsKPITotals is the compact previous-period payload backing the overview
// cards' deltas. It carries only the six headline metrics, never the full
// breakdown sections, to keep the response small.
type statsKPITotals struct {
	TotalMs        int64    `json:"totalMs"`
	TurnCount      int      `json:"turnCount"`
	ToolCallCount  int      `json:"toolCallCount"`
	TokensTotal    int      `json:"tokensTotal"`
	CacheHitRate   *float64 `json:"cacheHitRate"`
	WorkspaceCount int      `json:"workspaceCount"`
	Partial        bool     `json:"partial,omitempty"`
}

// statsRange echoes the inclusive date range that was actually used to
// compute the response (after applying defaults / clamping). The frontend
// uses this both to pre-fill the picker on first load and to draw an
// X-axis even when daily[] is empty.
type statsRange struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type statsWorkspaceRow struct {
	WorkspaceID   string `json:"workspaceId"`
	WorkspaceName string `json:"workspaceName"`
	Deleted       bool   `json:"deleted,omitempty"`
	usagestats.SectionTotals
}

// statsModelRow is the API-level row for a model bucket. ModelID is the
// raw stats key (or "" for the unattributed bucket); ModelName is the
// resolved display name, falling back to ModelID when the registry has
// no match — never empty so the UI doesn't have to second-guess.
type statsModelRow struct {
	ModelID   string `json:"modelId"`
	ModelName string `json:"modelName"`
	usagestats.SectionTotals
}

type statsDailyRow struct {
	Date string `json:"date"`
	usagestats.SectionTotals
	// Models is keyed by the raw model id (or unknownModelID). Display names are
	// provided separately in ModelNames so duplicate labels never collapse series.
	Models     map[string]usagestats.SectionTotals `json:"models,omitempty"`
	ModelNames map[string]string                   `json:"modelNames,omitempty"`
}

// defaultStatsLookbackDays is the window applied when callers omit `from`.
// Matches the spec ("缺 from 默认 30 天前") and the frontend's default
// "30 days" preset so direct API calls produce the same shape the UI
// shows by default.
const defaultStatsLookbackDays = 30

// StatsUsage returns the aggregated usage report for a date range.
//
// Query parameters (all optional):
//   - from: YYYY-MM-DD. Defaults to today minus defaultStatsLookbackDays.
//   - to:   YYYY-MM-DD. Defaults to today.
//
// Both bounds are inclusive. Pass `from=` (empty value) plus `all=1` to
// request the on-disk earliest month (All Time) — the picker uses this
// to short-circuit the 30-day default when the user picks "All".
func (h *Handler) StatsUsage(ctx context.Context, c *app.RequestContext) {
	from, fromErr := parseStatsDate(string(c.Query("from")))
	if fromErr != nil {
		httputil.BadRequest(c, "invalid from: "+fromErr.Error())
		return
	}
	to, toErr := parseStatsDate(string(c.Query("to")))
	if toErr != nil {
		httputil.BadRequest(c, "invalid to: "+toErr.Error())
		return
	}
	if !from.IsZero() && !to.IsZero() && from.After(to) {
		httputil.BadRequest(c, "from must be on or before to")
		return
	}

	allTime := strings.EqualFold(string(c.Query("all")), "1") || strings.EqualFold(string(c.Query("all")), "true")
	now := time.Now()
	if to.IsZero() {
		to = now
	}
	if from.IsZero() && !allTime {
		from = to.AddDate(0, 0, -(defaultStatsLookbackDays - 1))
	}
	if !from.IsZero() && !to.IsZero() && from.After(to) {
		httputil.BadRequest(c, "from must be on or before to")
		return
	}

	if h.usageStats == nil {
		// Should not happen — the service is wired in NewHandler. Return
		// an empty report rather than 500 so the UI stays usable.
		c.JSON(http.StatusOK, statsResponse{
			Range:       statsRange{From: dateOrEmpty(from), To: dateOrEmpty(to)},
			ByWorkspace: []statsWorkspaceRow{},
			ByModel:     []statsModelRow{},
			ByTool:      []usagestats.ToolAggregate{},
			Daily:       []statsDailyRow{},
			Note:        noteText,
		})
		return
	}

	workspaceID := strings.TrimSpace(string(c.Query("workspaceId")))
	pastDay := string(c.Query("hours")) == "24"
	if string(c.Query("activity")) == "1" {
		query := usagestats.ActivityQuery{
			From: from, To: to, WorkspaceID: workspaceID,
			AIProviderID: strings.TrimSpace(string(c.Query("aiProviderId"))), Hourly: pastDay,
		}
		if pastDay {
			query.To = now.Truncate(time.Millisecond)
			query.From = query.To.Add(-24 * time.Hour)
		}
		h.statsUsageActivity(ctx, c, query, !allTime && string(c.Query("compare")) == "1")
		return
	}
	if string(c.Query("dashboard")) == "1" {
		h.statsUsageDashboard(ctx, c, from, to, workspaceID, pastDay)
		return
	}

	getUsage := h.usageStats.GetUsage
	if workspaceID != "" {
		getUsage = func(from, to time.Time) (usagestats.UsageReport, error) {
			return h.usageStats.GetUsageForWorkspaces(from, to, []string{workspaceID})
		}
	}
	report, err := getUsage(from, to)
	resp := statsResponse{
		Range:  statsRange{From: report.From, To: report.To},
		ByTool: ensureToolRows(report.ByTool),
		Daily:  h.enrichDailyRows(report.Daily),
		Note:   noteText,
	}
	resp.ByWorkspace = h.enrichWorkspaceRows(report.ByWorkspace)
	resp.ByModel = h.enrichModelRows(report.ByModel)
	if err != nil {
		resp.Failed = true
		resp.Error = err.Error()
	}

	// Period-over-period comparison. Only meaningful for a bounded range:
	// "All Time" has no preceding window, so compare is skipped there.
	compare := strings.EqualFold(string(c.Query("compare")), "1") || strings.EqualFold(string(c.Query("compare")), "true")
	if compare && !resp.Failed && !allTime && !from.IsZero() && !to.IsZero() {
		// Length in days of the current inclusive window, then shift back by
		// that many days to land on the immediately-preceding equal window.
		prevFrom, prevTo := previousStatsDates(from, to)
		if prevReport, prevErr := getUsage(prevFrom, prevTo); prevErr == nil {
			resp.Previous = kpiTotals(prevReport)
		} else {
			logger.Warnf(ctx, "[stats] compute previous period failed: %v", prevErr)
		}
	}

	c.JSON(http.StatusOK, resp)
}

func previousStatsDates(from, to time.Time) (time.Time, time.Time) {
	calendarDay := func(t time.Time) time.Time {
		return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
	}
	days := int(calendarDay(to).Sub(calendarDay(from)).Hours() / 24)
	prevTo := from.AddDate(0, 0, -1)
	return prevTo.AddDate(0, 0, -days), prevTo
}

func (h *Handler) statsUsageActivity(ctx context.Context, c *app.RequestContext, query usagestats.ActivityQuery, compare bool) {
	report, err := h.usageStats.GetActivity(ctx, query)
	resp := statsResponse{
		Range: statsRange{From: report.From, To: report.To}, Activity: &report,
		ByWorkspace: h.enrichWorkspaceRows(report.ByWorkspace), ByModel: h.enrichModelRows(report.ByModel),
		ByTool: ensureToolRows(report.ByTool), Daily: []statsDailyRow{}, Note: noteText,
		AIProviderError: report.AttributionError,
	}
	if err != nil {
		resp.Failed, resp.Error = true, err.Error()
	} else if compare && !query.From.IsZero() && !query.To.IsZero() {
		previous := query
		if query.Hourly {
			previous.From, previous.To = query.From.Add(-24*time.Hour), query.From
		} else {
			previous.From, previous.To = previousStatsDates(query.From, query.To)
		}
		if prior, err := h.usageStats.GetActivity(ctx, previous); err == nil {
			resp.Previous = kpiTotals(prior.UsageReport)
			resp.Previous.Partial = prior.Partial
		} else {
			resp.ComparisonError = err.Error()
		}
	}
	for id := range report.AIProviderIDs {
		resp.AIProviderIDs = append(resp.AIProviderIDs, id)
	}
	h.enrichStatsScopes(ctx, &resp, report.Workspaces)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (h *Handler) statsUsageDashboard(ctx context.Context, c *app.RequestContext, from, to time.Time, workspaceID string, pastDay bool) {
	dashboard, err := h.usageStats.GetDashboard(ctx, from, to, workspaceID, pastDay)
	resp := statsResponse{
		Range: statsRange{From: dashboard.From, To: dashboard.To}, Dashboard: &dashboard,
		ByWorkspace: []statsWorkspaceRow{}, ByModel: []statsModelRow{},
		ByTool: []usagestats.ToolAggregate{}, Daily: []statsDailyRow{},
	}
	if err != nil {
		resp.Failed, resp.Error = true, err.Error()
	}
	for id := range dashboard.AIProviders {
		if id != "" {
			resp.AIProviderIDs = append(resp.AIProviderIDs, id)
		}
	}
	h.enrichStatsScopes(ctx, &resp, dashboard.Workspaces)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (h *Handler) enrichStatsScopes(ctx context.Context, resp *statsResponse, workspaces map[string]string) {
	if h.workspaceService != nil {
		for _, workspace := range h.workspaceService.List() {
			if workspace != nil {
				workspaces[workspace.ID] = workspace.Title
			}
		}
	}
	for id, title := range workspaces {
		if title == "" {
			title = id
		}
		resp.Workspaces = append(resp.Workspaces, statsWorkspaceOption{ID: id, Title: title})
	}
	sort.Slice(resp.Workspaces, func(i, j int) bool {
		a, b := resp.Workspaces[i], resp.Workspaces[j]
		if a.Title != b.Title {
			return a.Title < b.Title
		}
		return a.ID < b.ID
	})
	sort.Strings(resp.AIProviderIDs)
	if h.aiProviderCatalog != nil && len(resp.AIProviderIDs) > 0 {
		aiProviders, err := h.aiProviderCatalog.ResolveDisplayInfos(ctx, resp.AIProviderIDs)
		if err != nil {
			resp.AIProviderError = strings.TrimSpace(resp.AIProviderError + "\n" + err.Error())
		}
		for id, info := range aiProviders {
			info.IconURL = IconCacheURL(info.IconURL)
			aiProviders[id] = info
		}
		resp.AIProviders = aiProviders
	}
}

// kpiTotals folds a usage report down to the six headline metrics shown on
// the overview cards. WorkspaceCount is the number of workspaces that had any
// activity in the window, including historical workspaces that no longer have
// metadata on this machine.
func kpiTotals(report usagestats.UsageReport) *statsKPITotals {
	out := &statsKPITotals{WorkspaceCount: len(report.ByWorkspace)}
	var tokens usagestats.TokenTotals
	for _, ws := range report.ByWorkspace {
		out.TotalMs += ws.TotalMs
		out.TurnCount += ws.TurnCount
		out.ToolCallCount += ws.ToolCallCount
		out.TokensTotal += ws.Tokens.Total
		tokens.Reported += ws.Tokens.Reported
		tokens.Input += ws.Tokens.Input
		tokens.Output += ws.Tokens.Output
		tokens.CachedRead += ws.Tokens.CachedRead
		tokens.CachedWrite += ws.Tokens.CachedWrite
	}
	if rate, ok := statsCacheHitRate(tokens); ok {
		out.CacheHitRate = &rate
	}
	return out
}

// statsCacheHitRate mirrors the UI's provider-input cache-hit definition.
// Providers differ on whether Input already includes cached tokens, so the
// largest available input total is used and the result is capped at 100%.
func statsCacheHitRate(tokens usagestats.TokenTotals) (float64, bool) {
	reportedInput := max(0, tokens.Reported-tokens.Output)
	providerInput := max(reportedInput, max(0, tokens.Input), max(0, tokens.CachedRead+tokens.CachedWrite))
	if providerInput == 0 {
		return 0, false
	}
	return min(1, float64(max(0, tokens.CachedRead))/float64(providerInput)), true
}

// enrichWorkspaceRows binds a name-aggregated historical row back to the
// current machine when possible. A source ID match is preferred; otherwise a
// current workspace with the same persisted name is the same logical workspace.
// Rows that cannot be bound remain visible but are marked deleted so the UI does
// not offer a broken jump target.
func (h *Handler) enrichWorkspaceRows(rows []usagestats.WorkspaceAggregate) []statsWorkspaceRow {
	if len(rows) == 0 {
		return []statsWorkspaceRow{}
	}
	out := make([]statsWorkspaceRow, 0, len(rows))
	for _, row := range rows {
		entry := statsWorkspaceRow{
			WorkspaceID:   row.WorkspaceID,
			WorkspaceName: row.WorkspaceName,
			SectionTotals: row.SectionTotals,
		}
		bound := false
		if h.workspaceService != nil {
			workspaceIDs := row.WorkspaceIDs
			if len(workspaceIDs) == 0 && row.WorkspaceID != "" {
				workspaceIDs = []string{row.WorkspaceID}
			}
			for _, workspaceID := range workspaceIDs {
				if ws, ok := h.workspaceService.Get(workspaceID); ok && ws != nil {
					entry.WorkspaceID = ws.ID
					if entry.WorkspaceName == "" {
						entry.WorkspaceName = ws.Title
					}
					bound = true
					break
				}
			}
			if !bound && entry.WorkspaceName != "" {
				for _, ws := range h.workspaceService.List() {
					if ws != nil && strings.TrimSpace(ws.Title) == entry.WorkspaceName {
						entry.WorkspaceID = ws.ID
						bound = true
						break
					}
				}
			}
		}
		if entry.WorkspaceName == "" {
			entry.WorkspaceName = row.WorkspaceID
		}
		entry.Deleted = h.workspaceService != nil && !bound
		out = append(out, entry)
	}
	return out
}

func (h *Handler) enrichModelRows(rows []usagestats.ModelAggregate) []statsModelRow {
	if len(rows) == 0 {
		return []statsModelRow{}
	}
	out := make([]statsModelRow, 0, len(rows))
	for _, row := range rows {
		entry := statsModelRow{
			ModelID:       row.ModelID,
			SectionTotals: row.SectionTotals,
		}
		if entry.ModelID == "" {
			entry.ModelID = unknownModelID
		}
		entry.ModelName = entry.ModelID
		out = append(out, entry)
	}
	return out
}

func (h *Handler) enrichDailyRows(rows []usagestats.DailyAggregate) []statsDailyRow {
	if len(rows) == 0 {
		return []statsDailyRow{}
	}
	out := make([]statsDailyRow, 0, len(rows))
	for _, row := range rows {
		entry := statsDailyRow{
			Date:          row.Date,
			SectionTotals: row.SectionTotals,
		}
		if len(row.Models) > 0 {
			entry.Models = make(map[string]usagestats.SectionTotals, len(row.Models))
			entry.ModelNames = make(map[string]string, len(row.Models))
			for rawID, totals := range row.Models {
				modelID := rawID
				if modelID == "" {
					modelID = unknownModelID
				}
				cur := entry.Models[modelID]
				addStatsSection(&cur, &totals)
				entry.Models[modelID] = cur
				entry.ModelNames[modelID] = modelID
			}
		}
		out = append(out, entry)
	}
	return out
}

func ensureToolRows(rows []usagestats.ToolAggregate) []usagestats.ToolAggregate {
	if len(rows) == 0 {
		return []usagestats.ToolAggregate{}
	}
	return rows
}

func addStatsSection(dst, src *usagestats.SectionTotals) {
	dst.TotalMs += src.TotalMs
	dst.TurnCount += src.TurnCount
	dst.AssistantCount += src.AssistantCount
	dst.ThoughtCount += src.ThoughtCount
	dst.ToolCallCount += src.ToolCallCount
	dst.Tokens.Total += src.Tokens.Total
	dst.Tokens.Reported += src.Tokens.Reported
	dst.Tokens.Input += src.Tokens.Input
	dst.Tokens.Output += src.Tokens.Output
	dst.Tokens.CachedRead += src.Tokens.CachedRead
	dst.Tokens.CachedWrite += src.Tokens.CachedWrite
	dst.Tokens.Reasoning += src.Tokens.Reasoning
	dst.Tokens.ImageEstimate += src.Tokens.ImageEstimate
	dst.Tokens.Estimated += src.Tokens.Estimated
	dst.Tokens.ReportedTurns += src.Tokens.ReportedTurns
	dst.Tokens.EstimatedTurns += src.Tokens.EstimatedTurns
	dst.Tokens.Assistant += src.Tokens.Assistant
	dst.Tokens.Thought += src.Tokens.Thought
	dst.Tokens.ToolCall += src.Tokens.ToolCall
}

// parseStatsDate accepts an empty string (zero time) or YYYY-MM-DD; any
// other format is an error.
func parseStatsDate(s string) (time.Time, error) {
	if s == "" {
		return time.Time{}, nil
	}
	return time.ParseInLocation("2006-01-02", s, time.Local)
}

func dateOrEmpty(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.Format("2006-01-02")
}

// noteText is the i18n key the frontend looks up for the "tokens are local
// estimates, not API billing" banner. Placed in the response so a single
// HTTP call yields everything the UI needs to render.
const noteText = "stats.tokensLocalEstimateNote"

// unknownModelID is the canonical display key for the "couldn't attribute
// model" bucket. Keep this aligned with the stats-page daily residual key.
const unknownModelID = "(unknown model)"
