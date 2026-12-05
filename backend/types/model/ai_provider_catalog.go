package model

const AIProviderCatalogVersion = 1

type AIProviderCatalogSource string

const (
	AIProviderCatalogSourceBuiltin AIProviderCatalogSource = "builtin"
	AIProviderCatalogSourceCustom  AIProviderCatalogSource = "custom"
)

type AIProviderLifecycle string

const (
	AIProviderLifecycleActive   AIProviderLifecycle = "active"
	AIProviderLifecycleDeleting AIProviderLifecycle = "deleting"
	AIProviderLifecycleDeleted  AIProviderLifecycle = "deleted"
)

// AIProviderRuntimeDefinition is the structured, shell-free command used to start
// an ACP server. Args are ordered and each element is passed as one argv value.
type AIProviderRuntimeDefinition struct {
	Bin        string   `json:"bin"`
	ACPProgram string   `json:"acp_program"`
	ACPArgs    []string `json:"acp_args"`
}

type AIProviderRuntimeBinding struct {
	AIProviderID string                      `json:"ai_provider_id"`
	Revision     string                      `json:"revision"`
	RuntimeKey   string                      `json:"runtime_key"`
	Definition   AIProviderRuntimeDefinition `json:"definition"`
}

// AIProviderRuntimeRevision is persisted even when it is no longer current if a
// session or unfinished execution still references it.
type AIProviderRuntimeRevision struct {
	Revision   string                      `json:"revision"`
	Definition AIProviderRuntimeDefinition `json:"definition"`
}

// CustomAIProvider is the durable custom portion of the AI Provider directory. Management
// workflows own validation and revision creation; the catalog preserves their
// result without flattening structured argv values.
type CustomAIProvider struct {
	AIProviderID          string                      `json:"ai_provider_id"`
	DisplayName           string                      `json:"display_name"`
	IconURL               string                      `json:"icon_url"`
	SupportsHeadlessPrint bool                        `json:"supports_headless_print"`
	Lifecycle             AIProviderLifecycle         `json:"lifecycle"`
	DeleteCleanupStarted  bool                        `json:"delete_cleanup_started,omitempty"`
	DeleteError           string                      `json:"delete_error,omitempty"`
	CurrentRevision       string                      `json:"current_revision"`
	Revisions             []AIProviderRuntimeRevision `json:"revisions"`
}

type AIProviderCatalogSnapshot struct {
	Version          int                                    `json:"version"`
	AIProviders      []CustomAIProvider                     `json:"aiProviders"`
	BuiltinRevisions map[string][]AIProviderRuntimeRevision `json:"builtin_revisions,omitempty"`
}

type AIProviderCatalogIdentifier struct {
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

// AIProviderCatalogItem is the ordinary management-directory projection. Custom
// historical revisions stay in the persisted record and are returned only by
// the single-AI Provider detail endpoint.
type AIProviderCatalogItem struct {
	AIProviderID          string                        `json:"ai_provider_id"`
	Source                AIProviderCatalogSource       `json:"source"`
	DisplayName           string                        `json:"display_name"`
	IconURL               string                        `json:"icon_url"`
	Definition            AIProviderRuntimeDefinition   `json:"definition"`
	CLIExecutableEnv      string                        `json:"cli_executable_env,omitempty"`
	HistoricalIdentifiers []AIProviderCatalogIdentifier `json:"historical_identifiers,omitempty"`
	SupportsHeadlessPrint bool                          `json:"supports_headless_print"`
	Deprecated            bool                          `json:"deprecated"`
	Lifecycle             AIProviderLifecycle           `json:"lifecycle"`
	CurrentRevision       string                        `json:"current_revision,omitempty"`
	InstallMethod         string                        `json:"install_method,omitempty"`
	InstallCommands       []string                      `json:"install_commands,omitempty"`
	UninstallCommands     []string                      `json:"uninstall_commands,omitempty"`
	InstallInstructions   string                        `json:"install_instructions,omitempty"`
	AutoInstallable       bool                          `json:"auto_installable,omitempty"`
	AutoUninstallable     bool                          `json:"auto_uninstallable,omitempty"`
	Installed             bool                          `json:"installed"`
	Availability          string                        `json:"availability"`
	AvailabilityError     string                        `json:"availability_error,omitempty"`
	LastValidationStatus  string                        `json:"last_validation_status,omitempty"`
	LastValidationError   string                        `json:"last_validation_error,omitempty"`
	LastValidationAt      int64                         `json:"last_validation_at,omitempty"`
	DeleteError           string                        `json:"delete_error,omitempty"`
	Refreshing            bool                          `json:"refreshing,omitempty"`
}

type AIProviderCatalogResponse struct {
	Code        int                     `json:"code"`
	AIProviders []AIProviderCatalogItem `json:"aiProviders"`
}

type CustomAIProviderUpsertRequest struct {
	DisplayName           string                      `json:"display_name"`
	IconURL               string                      `json:"icon_url"`
	SupportsHeadlessPrint bool                        `json:"supports_headless_print"`
	Definition            AIProviderRuntimeDefinition `json:"definition"`
	Environment           []AIProviderEnvironmentItem `json:"environment,omitempty"`
}

type AIProviderEnvironmentItem struct {
	Key     string `json:"key"`
	Value   string `json:"value"`
	Enabled bool   `json:"enabled"`
}

type CustomAIProviderResponse struct {
	Code       int                   `json:"code"`
	AIProvider AIProviderCatalogItem `json:"aiProvider"`
	Warning    string                `json:"warning,omitempty"`
}

type AIProviderCatalogDetailResponse struct {
	Code       int                         `json:"code"`
	AIProvider AIProviderCatalogItem       `json:"aiProvider"`
	Revisions  []AIProviderRuntimeRevision `json:"revisions"`
}

type AIProviderRevalidateRequest struct {
	Revision string `json:"revision,omitempty"`
}

type AIProviderDeleteRequest struct {
	Force bool `json:"force,omitempty"`
}

type AIProviderDeleteImpact struct {
	AIProviderID      string   `json:"ai_provider_id"`
	ClearedSettings   []string `json:"cleared_settings"`
	RetainedWorkflows []string `json:"retained_workflows"`
	RetainedSchedules []string `json:"retained_schedules"`
	RetainedJobs      []string `json:"retained_jobs"`
	RetainedSessions  []string `json:"retained_sessions"`
	BlockingJobIDs    []string `json:"blocking_job_ids"`
}

type AIProviderDeleteImpactResponse struct {
	Code   int                    `json:"code"`
	Impact AIProviderDeleteImpact `json:"impact"`
}

type AIProviderDeleteStopResult struct {
	JobID      string `json:"job_id"`
	GraphRunID string `json:"graph_run_id,omitempty"`
	Stopped    bool   `json:"stopped"`
	Error      string `json:"error,omitempty"`
}

type AIProviderDeleteResult struct {
	Status      string                       `json:"status"`
	StopResults []AIProviderDeleteStopResult `json:"stop_results,omitempty"`
	Impact      AIProviderDeleteImpact       `json:"impact"`
}

type AIProviderDeleteResponse struct {
	Code   int                    `json:"code"`
	Result AIProviderDeleteResult `json:"result"`
}
