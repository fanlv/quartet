package model

import "github.com/fanlv/sophia/backend/types/chatmessage"

type HistoryMessage struct {
	ID               string           `json:"id"`
	Role             MessageRole      `json:"role"`
	Content          string           `json:"content"`
	ReasoningContent string           `json:"reasoningContent,omitempty"`
	ToolCallID       string           `json:"toolCallId,omitempty"`
	ToolCalls        []ToolCallInfo   `json:"toolCalls,omitempty"`
	ImageUrls        []string         `json:"imageUrls,omitempty"`
	FileAttachments  []FileAttachment `json:"fileAttachments,omitempty"`
	IsShellOutput    bool             `json:"isShellOutput,omitempty"`
	IsThinking       bool             `json:"isThinking,omitempty"`
	// Failed is true for role=tool messages whose stored content carries
	// the "[failed] " prefix. The server detects the prefix once and
	// surfaces this flag so the frontend can paint the tool bubble with
	// the correct error status on history reload without re-parsing the
	// content itself.
	Failed bool `json:"failed,omitempty"`
	// Placeholder is true for role=tool messages the round builder
	// synthesised as a placeholder when a round was flushed without its
	// tool result arriving (cancellation / interruption / superseded).
	// Placeholders have the stored content "[placeholder] <reason>" and
	// are NOT "[failed]". Separate from Failed so the frontend can pick
	// a distinct icon / tooltip — rendering a placeholder as a green
	// "completed" bubble (the pre-fix behaviour) contradicts what the
	// user last saw on-screen before the run was interrupted.
	Placeholder       bool   `json:"placeholder,omitempty"`
	PlaceholderReason string `json:"placeholderReason,omitempty"`
	// Duration tracking timestamps (unix millis)
	StartedAt         int64                   `json:"startedAt,omitempty"`
	FinishedAt        int64                   `json:"finishedAt,omitempty"`
	ThoughtStartedAt  int64                   `json:"thoughtStartedAt,omitempty"`
	ThoughtFinishedAt int64                   `json:"thoughtFinishedAt,omitempty"`
	RoundUsage        *chatmessage.RoundUsage `json:"roundUsage,omitempty"`
}

type ToolCallInfo struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type GetMessagesResponse struct {
	ModelID         string           `json:"modelId"`
	Type            string           `json:"type,omitempty"`
	Messages        []HistoryMessage `json:"messages"`
	TokenUsage      *TokenUsage      `json:"tokenUsage,omitempty"`
	Workdir         string           `json:"workdir,omitempty"`
	ACPMode         string           `json:"acpMode,omitempty"`
	ACPThoughtLevel string           `json:"acpThoughtLevel,omitempty"`
	Page            *MessagePageInfo `json:"page,omitempty"`
}

type MessagePageInfo struct {
	HasMoreBefore bool   `json:"hasMoreBefore"`
	BeforeCursor  string `json:"beforeCursor,omitempty"`
}

type SessionTokenUsageResponse struct {
	TokenUsage TokenUsage `json:"tokenUsage"`
}

// PublicGetMessagesResponse contains only the conversation and the AI Provider
// identity needed to render it. Runtime selections, token usage and workdir
// remain private even when the Job itself is shared.
type PublicGetMessagesResponse struct {
	Type        string                           `json:"type,omitempty"`
	Messages    []HistoryMessage                 `json:"messages"`
	AIProviders map[string]AIProviderDisplayInfo `json:"aiProviders,omitempty"`
	Page        *MessagePageInfo                 `json:"page,omitempty"`
}

// AIProviderDisplayInfo is the minimal display projection of an AI Provider record,
// resolved on demand for historical references (session serve commands,
// graph node snapshot AI Provider types) so old jobs keep rendering after the
// AI Provider was renamed or deleted. It deliberately excludes runtime
// definitions, revisions, install data and availability errors.
type AIProviderDisplayInfo struct {
	AIProviderID string `json:"aiProviderId"`
	DisplayName  string `json:"displayName"`
	IconURL      string `json:"iconUrl"`
	Deleted      bool   `json:"deleted"`
}

type ResolveAIProviderDisplayInfoRequest struct {
	IDs []string `json:"ids"`
}

type ResolveAIProviderDisplayInfoResponse struct {
	AIProviders map[string]AIProviderDisplayInfo `json:"aiProviders"`
}

// PublicJobResponse is the deliberately small snapshot served to anonymous
// share viewers. Keep this separate from Job: adding an internal Job field
// must never make that field public by accident.
type PublicJobResponse struct {
	ID                  string                           `json:"id"`
	Title               string                           `json:"title"`
	Mode                JobMode                          `json:"mode"`
	Status              JobStatus                        `json:"status"`
	StartedAt           int64                            `json:"startedAt,omitempty"`
	FinishedAt          int64                            `json:"finishedAt,omitempty"`
	TotalTurnDurationMs int64                            `json:"totalTurnDurationMs,omitempty"`
	GraphRunID          string                           `json:"graphRunId,omitempty"`
	SessionIDs          []string                         `json:"sessionIds"`
	Progress            *PublicJobProgress               `json:"progress,omitempty"`
	LastRunOutcome      RunOutcome                       `json:"lastRunOutcome,omitempty"`
	LastEventSeq        uint64                           `json:"lastEventSeq"`
	ServerTime          int64                            `json:"serverTime"`
	AIProviders         map[string]AIProviderDisplayInfo `json:"aiProviders,omitempty"`
	ShareContext        PublicShareContext               `json:"shareContext"`
}

type PublicJobProgress struct {
	LastError string `json:"lastError,omitempty"`
}

type PublicShareContext struct {
	AgentName string `json:"agentName,omitempty"`
}

type ConfigureJobShareRequest struct {
	ShowAgentName *bool `json:"showAgentName,omitempty"`
}

type ConfigureJobShareResponse struct {
	ShareToken    string `json:"shareToken"`
	ShowAgentName bool   `json:"showAgentName"`
}

type GetPromptResponse struct {
	Code   int    `json:"code"`
	Prompt string `json:"prompt"`
	// Path is the on-disk source file for file-backed prompt keys (SOUL /
	// USER / MEMORY). Empty when the key is stored in the prompt DB.
	Path string `json:"path,omitempty"`
}

type SavePromptResponse struct {
	Code int `json:"code"`
}

type AIProviderInfo struct {
	AIProviderID  string                    `json:"ai_provider_id"`
	Revision      string                    `json:"revision,omitempty"`
	Type          string                    `json:"type"`
	EnvKey        string                    `json:"env_key,omitempty"`
	ModelID       string                    `json:"model_id"`
	DisplayName   string                    `json:"display_name"`
	IconURL       string                    `json:"icon_url"`
	Availability  string                    `json:"availability,omitempty"`
	Available     bool                      `json:"available"`
	Refreshing    bool                      `json:"refreshing,omitempty"`
	Error         string                    `json:"error,omitempty"`
	Capabilities  []string                  `json:"capabilities,omitempty"`
	Models        *SessionModelState        `json:"models,omitempty"`
	Modes         *SessionModeState         `json:"modes,omitempty"`
	ThoughtLevels *SessionThoughtLevelState `json:"thoughtLevels,omitempty"`
}

// Availability separates an installed runtime needing credentials from a
// broken runtime. Callers still gate execution on Success, never on installation.
func (e ACPProbeCacheEntry) Availability() string {
	if e.Refreshing && e.RefreshedAt == 0 {
		return "validating"
	}
	if e.Success {
		return "available"
	}
	if e.AuthenticationRequired {
		return "needs_authentication"
	}
	return "unavailable"
}

type SessionModelState struct {
	AvailableModels []ModelInfoACP `json:"availableModels"`
	CurrentModelId  string         `json:"currentModelId"`
}

type ModelInfoACP struct {
	Description *string `json:"description,omitempty"`
	ModelId     string  `json:"modelId"`
	Name        string  `json:"name"`
}

type SessionModeState struct {
	AvailableModes []ACPSessionMode `json:"availableModes"`
	CurrentModeId  string           `json:"currentModeId"`
}

type ACPSessionMode struct {
	Description *string `json:"description,omitempty"`
	Id          string  `json:"id"`
	Name        string  `json:"name"`
}

type SessionThoughtLevelState struct {
	AvailableThoughtLevels []ACPThoughtLevel `json:"availableThoughtLevels"`
	CurrentThoughtLevelId  string            `json:"currentThoughtLevelId"`
	// ConfigId is the ACP config option id used to set this value (e.g.
	// "reasoning_effort"). Unlike mode, thought_level has no dedicated RPC,
	// so the setter goes through SetSessionConfigOption with this id.
	ConfigId string `json:"configId,omitempty"`
}

type ACPThoughtLevel struct {
	Description *string `json:"description,omitempty"`
	Id          string  `json:"id"`
	Name        string  `json:"name"`
}

const ACPProbeCacheVersion = 2

// ACPProbeCacheEntry is the persisted validation and selector state for one
// stable AIProviderID. Revision and EnvVersion make stale results unusable without
// deleting the diagnostic record.
type ACPProbeCacheEntry struct {
	AIProviderID           string                    `json:"ai_provider_id"`
	Revision               string                    `json:"revision"`
	RuntimeKey             string                    `json:"runtime_key"`
	EnvVersion             int64                     `json:"env_version"`
	Success                bool                      `json:"success"`
	Error                  string                    `json:"error,omitempty"`
	AuthenticationRequired bool                      `json:"authentication_required,omitempty"`
	Refreshing             bool                      `json:"refreshing,omitempty"`
	RefreshedAt            int64                     `json:"refreshed_at,omitempty"`
	Models                 *SessionModelState        `json:"models,omitempty"`
	Modes                  *SessionModeState         `json:"modes,omitempty"`
	ThoughtLevels          *SessionThoughtLevelState `json:"thoughtLevels,omitempty"`
}

// ACPProbeCacheSnapshot is the last complete in-memory ACP cache written to
// disk. RefreshedAt is Unix milliseconds and controls the disk write interval.
type ACPProbeCacheSnapshot struct {
	Version     int                           `json:"version"`
	RefreshedAt int64                         `json:"refreshed_at"`
	Entries     map[string]ACPProbeCacheEntry `json:"entries"`
}

// ACPConfigState is the response of an ACP live-config switch. Each selector
// list is populated only when the underlying ACP response carried a refreshed
// list for it: switching model or thought_level returns the full linked
// ConfigOptions (so both may refresh together), while switching mode carries
// no ConfigOptions and leaves all three nil. The frontend refreshes the
// non-nil lists and keeps its current values for the nil ones.
type ACPConfigState struct {
	Models        *SessionModelState        `json:"models,omitempty"`
	Modes         *SessionModeState         `json:"modes,omitempty"`
	ThoughtLevels *SessionThoughtLevelState `json:"thoughtLevels,omitempty"`
}

type AIProviderListResponse struct {
	Code           int              `json:"code"`
	AIProviderList []AIProviderInfo `json:"ai_provider_list"`
	Workdir        string           `json:"workdir"`
	JobEnable      bool             `json:"job_enable"`
}

type CreateJobResponse struct {
	JobID     string `json:"jobId"`
	CreatedAt int64  `json:"createdAt"`
	Status    string `json:"status,omitempty"`
}

// JobMessageReceipt describes the execution of one accepted Job message.
type JobMessageReceipt struct {
	ClientMessageID string             `json:"clientMessageId"`
	State           ClientMessageState `json:"messageState"`
	AcceptedAt      int64              `json:"acceptedAt"`
	FinishedAt      int64              `json:"finishedAt,omitempty"`
	SessionID       string             `json:"sessionId,omitempty"`
	Error           string             `json:"error,omitempty"`
}

// JobSummary is the compact DTO used by the job list endpoint. It deliberately
// excludes the job's large nested payloads (config trees, per-step result
// arrays, which can each be hundreds of KB on long-lived jobs) so the list
// stays cheap to serialize and transfer. Callers that need those fields must
// hit the detail endpoint (GET /api/v1/job/:jobId) which returns the full Job.
type JobSummary struct {
	ID              string    `json:"id"`
	Title           string    `json:"title"`
	AIProviderID    string    `json:"aiProviderId,omitempty"`
	ModelID         string    `json:"modelId,omitempty"`
	ACPMode         string    `json:"acpMode,omitempty"`
	ACPThoughtLevel string    `json:"acpThoughtLevel,omitempty"`
	Status          JobStatus `json:"status"`
	Mode            JobMode   `json:"mode"`
	AgentID         string    `json:"agentId,omitempty"`
	Workdir         string    `json:"workdir,omitempty"`
	CreatedAt       int64     `json:"createdAt"`
	UpdatedAt       int64     `json:"updatedAt"`
	PinnedAt        int64     `json:"pinnedAt,omitempty"`
	SessionCount    int       `json:"sessionCount"`
	ScheduleID      string    `json:"scheduleId,omitempty"`
	ShareToken      string    `json:"shareToken,omitempty"`
}

type ListJobsResponse struct {
	Jobs       []JobSummary `json:"jobs"`
	NextCursor string       `json:"nextCursor,omitempty"`
	HasMore    bool         `json:"hasMore"`
	Version    int64        `json:"version,omitempty"`
	// DailyStats is keyed by YYYY-MM-DD and carries the per-day total of
	// duration (ms) and turn count for the agent this list belongs
	// to. Only the days that appear in the current page are populated;
	// days with no data are absent (the frontend treats absence as "no
	// statistics").
	DailyStats map[string]DailyStatsEntry `json:"dailyStats,omitempty"`
}

type RunningChatSession struct {
	JobID      string           `json:"jobId"`
	AgentID    string           `json:"agentId"`
	Mode       JobMode          `json:"mode"`
	SessionID  string           `json:"sessionId"`
	ScheduleID string           `json:"scheduleId,omitempty"`
	Title      string           `json:"title"`
	Agent      JobAgentIdentity `json:"agent"`
	StartedAt  int64            `json:"startedAt"`
}

// DailyStatsEntry is the per-day total exposed alongside the job list.
// Kept intentionally small so it can be sent on every list request
// without bloating the response.
type DailyStatsEntry struct {
	TotalMs   int64 `json:"totalMs"`
	TurnCount int   `json:"turnCount"`
}

type AgentSummary struct {
	ID                string `json:"id"`
	Version           uint64 `json:"version"`
	Title             string `json:"title"`
	Description       string `json:"description"`
	Workdir           string `json:"workdir"`
	DefaultAIProvider string `json:"defaultAIProvider"`
	DefaultModel      string `json:"defaultModel"`
	Color             string `json:"color,omitempty"`
	Favorite          bool   `json:"favorite"`
	SortOrder         int    `json:"sortOrder"`
	CreatedAt         int64  `json:"createdAt"`
	UpdatedAt         int64  `json:"updatedAt"`

	IsMain              bool   `json:"isMain"`
	DefaultThoughtLevel string `json:"defaultThoughtLevel,omitempty"`
	AvatarURL           string `json:"avatarUrl,omitempty"`
}

// ---- Scheduled Task responses ----

type ScheduleInfo struct {
	PlanState       string `json:"planState,omitempty"`
	StateReason     string `json:"stateReason,omitempty"`
	WorkflowVersion string `json:"workflowVersion,omitempty"`
	ApprovalPreview string `json:"approvalPreview,omitempty"`
	TimerSpec
	ID   string `json:"id"`
	Name string `json:"name"`
	// Enabled is the effective activation state on the responding machine.
	Enabled          bool      `json:"enabled"`
	CronExpr         string    `json:"cronExpr"`
	GraphWorkflowID  string    `json:"graphWorkflowId,omitempty"`
	AgentID          string    `json:"agentId,omitempty"`
	Workdir          string    `json:"workdir,omitempty"`
	MaxConcurrent    int       `json:"maxConcurrent,omitempty"`
	Timeout          int       `json:"timeout,omitempty"`
	LastRunAt        *int64    `json:"lastRunAt,omitempty"`
	LastRunJobID     string    `json:"lastRunJobID,omitempty"`
	LastStatus       JobStatus `json:"lastStatus,omitempty"`
	LastTriggerError string    `json:"lastTriggerError,omitempty"`
	NextRunAt        *int64    `json:"nextRunAt,omitempty"`
	RunCount         int       `json:"runCount"`
	CreatedAt        int64     `json:"createdAt"`
	UpdatedAt        int64     `json:"updatedAt"`

	// LatestJob links to the most recent execution with a Job that still exists.
	LatestJob *TimerJobReference `json:"latestJob,omitempty"`
}

type CreateScheduleResponse struct {
	Schedule ScheduleInfo `json:"schedule"`
}

type ListSchedulesResponse struct {
	Schedules []ScheduleInfo `json:"schedules"`
}
