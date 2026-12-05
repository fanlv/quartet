// Package usagestats records and queries per-step Quartet usage statistics.
//
// Data is bucketed by (workspace, day, model) with secondary breakdowns by
// activity kind (assistant / thought / toolcall) and by tool command name.
// Each step / turn produces one Snapshot delivered to the Recorder; the
// Reader exposes day-level totals (for the Job List header) and range-level
// aggregates (for the stats page) by reading the same monthly-sharded JSON
// files on disk.
//
// Provider-reported token counts and local tokenizer estimates are stored in
// separate fields. Callers must not interpret Estimated as an API-billable
// value.
package usagestats

// currentSchemaVersion is the only on-disk layout this build reads or writes.
// A month file carrying any other version is rejected rather than upgraded:
// converting stored data is an operational task, not a runtime one.
const currentSchemaVersion = 3

// SectionTotals is the value that lives at every aggregation node:
// the day-level total bucket, every per-model subbucket, every per-tool
// subbucket of the per-day or per-model bucket.
//
// Fields are accumulated independently by the Recorder; no field is derived
// from another at write time. Counts and totals are never decremented.
type SectionTotals struct {
	TotalMs        int64       `json:"totalMs"`
	TurnCount      int         `json:"turnCount"`
	AssistantCount int         `json:"assistantCount"`
	ThoughtCount   int         `json:"thoughtCount"`
	ToolCallCount  int         `json:"toolCallCount"`
	Tokens         TokenTotals `json:"tokens"`
}

// TokenTotals keeps provider-reported consumption separate from local
// estimates. Total is the API-facing aggregate across all recorded turns;
// Reported and Estimated explain its composition. Input, Output, cached
// read/write, and Reasoning are provider-reported details. ImageEstimate is a
// descriptive subset already included in provider input or the estimated total,
// never an additional contribution to Total. Assistant/Thought/ToolCall remain
// local output-segment estimates.
//
// ReportedTurns and EstimatedTurns are coverage counters, not token counts.
// Every recorded turn contributes to exactly one of them, so
// ReportedTurns+EstimatedTurns always equals TurnCount for a bucket. A Graph
// turn with mixed retry sources is conservatively classified as estimated.
type TokenTotals struct {
	Total          int `json:"total"`
	Reported       int `json:"reported"`
	Input          int `json:"input"`
	Output         int `json:"output"`
	CachedRead     int `json:"cachedRead"`
	CachedWrite    int `json:"cachedWrite"`
	Reasoning      int `json:"reasoning"`
	ImageEstimate  int `json:"imageEstimate"`
	Estimated      int `json:"estimated"`
	ReportedTurns  int `json:"reportedTurns"`
	EstimatedTurns int `json:"estimatedTurns"`
	Assistant      int `json:"assistant"`
	Thought        int `json:"thought"`
	ToolCall       int `json:"toolCall"`
}

// ProviderTokenUsage is one turn's authoritative provider usage. Values are
// kept verbatim; Total is not derived because provider accounting semantics can
// differ and the reported value is the source of truth.
type ProviderTokenUsage struct {
	Total       int
	Input       int
	Output      int
	CachedRead  int
	CachedWrite int
	Reasoning   int
}

// ToolBucket is the value of one entry in the `tools` map. We deliberately
// do not split tokens by tool — the design keeps token attribution at the
// day / model level only.
type ToolBucket struct {
	Count   int   `json:"count"`
	TotalMs int64 `json:"totalMs"`
}

// ModelBucket is one entry in the `models` map nested under a DayBucket.
// It carries the same field set as the day-level total plus its own tools
// breakdown, so a UI showing "what did opus do today on this workspace?"
// reads from a single struct.
type ModelBucket struct {
	SectionTotals
	Tools map[string]*ToolBucket `json:"tools,omitempty"`
}

// DayBucket is the value at workspace[YYYY-MM-DD]. It preserves the workspace
// name used when the activity was recorded, plus the day total, per-model
// breakdown, and day-level per-tool breakdown.
type DayBucket struct {
	SectionTotals
	WorkspaceName string                  `json:"workspaceName,omitempty"`
	Tools         map[string]*ToolBucket  `json:"tools,omitempty"`
	Models        map[string]*ModelBucket `json:"models,omitempty"`
	Usage         []turnUsage             `json:"usage,omitempty"`
}

// MonthFile is the on-disk shape of one month-sharded JSON file. The outer
// key is workspaceId, then YYYY-MM-DD. Days outside the file's month never
// appear: cross-month writes naturally split into two file mutations.
type MonthFile struct {
	SchemaVersion int                              `json:"schemaVersion"`
	AppliedEvents map[string]bool                  `json:"appliedEvents,omitempty"`
	Workspaces    map[string]map[string]*DayBucket `json:"workspaces"`
}

// Snapshot is the unit the Recorder consumes — one step's worth of usage.
// WorkspaceName may be left empty when the Recorder has a name resolver; all
// other fields are filled by the caller (typically the AI Provider event handler
// Accumulator).
type Snapshot struct {
	// EventID is a stable, globally unique completion identifier. Re-recording
	// the same ID in its month is a no-op, which is what makes retries and
	// crash-recovery replays safe. Snapshots without one are dropped.
	EventID        string
	WorkspaceID    string
	WorkspaceName  string
	ModelID        string
	AIProviderID   string
	SessionID      string
	FinishedAtMs   int64
	DurationMs     int64
	AssistantCount int
	ThoughtCount   int
	ToolCallCount  int
	Tokens         TokenTotals
	Tools          map[string]ToolBucket
	Breakdown      UsageBreakdown
	modelUsage     []turnModelUsage
}

// turnUsage stores only accounting data. It shares the monthly write and event
// deduplication boundary with the existing counters.
type turnUsage struct {
	FinishedAtMs int64            `json:"at"`
	SessionID    string           `json:"sessionId,omitempty"`
	AIProviderID string           `json:"aiProviderId,omitempty"`
	ModelID      string           `json:"modelId,omitempty"`
	Tokens       int              `json:"tokens"`
	Breakdown    *UsageBreakdown  `json:"breakdown,omitempty"`
	Models       []turnModelUsage `json:"models,omitempty"`
	Activity     *turnActivity    `json:"activity,omitempty"`
}

// The recorder owns these values after appending the Turn. Month snapshots
// share them because neither the totals nor the tool map is mutated.
type turnActivity struct {
	SectionTotals
	Tools map[string]ToolBucket `json:"tools,omitempty"`
}

type turnModelUsage struct {
	ModelID   string         `json:"modelId"`
	Breakdown UsageBreakdown `json:"breakdown"`
	CostUSD   float64        `json:"costUsd,omitempty"`
}

// SessionAIProviderID reads usage attribution when a runner exposes the session
// binding. Synthetic runners can still record unattributed usage.
func SessionAIProviderID(runner any, sessionID string) string {
	if resolver, ok := runner.(interface{ SessionAIProviderID(string) string }); ok && sessionID != "" {
		return resolver.SessionAIProviderID(sessionID)
	}
	return ""
}
