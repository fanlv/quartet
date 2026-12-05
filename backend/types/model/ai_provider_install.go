package model

// AIProviderInstallCandidate describes one not-yet-installed built-in AI Provider shown
// in the add-ai-provider form. Manual-only entries carry Instructions and no
// InstallCommands.
type AIProviderInstallCandidate struct {
	AIProviderID    string   `json:"ai_provider_id"`
	Bin             string   `json:"bin"`
	ACPProgram      string   `json:"acp_program"`
	Command         string   `json:"command"`
	DisplayName     string   `json:"display_name"`
	IconURL         string   `json:"icon_url"`
	InstallMethod   string   `json:"install_method"`
	InstallCommands []string `json:"install_commands,omitempty"`
	Instructions    string   `json:"instructions,omitempty"`
	AutoInstallable bool     `json:"auto_installable"`
}

type AIProviderInstallCandidatesResponse struct {
	Code       int                          `json:"code"`
	Candidates []AIProviderInstallCandidate `json:"candidates"`
}

// AIProviderInstallRequest installs a built-in AI Provider by its catalog AIProviderID. The
// backend only ever runs the preset catalog flow for that AIProviderID — clients
// cannot supply commands.
type AIProviderInstallRequest struct {
	AIProviderID string `json:"ai_provider_id"`
}

// AIProviderInstallStepResult is the complete outcome of one executed install
// step. Stdout/Stderr are returned verbatim.
type AIProviderInstallStepResult struct {
	Display    string `json:"display"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	ExitCode   int    `json:"exit_code"`
	TimedOut   bool   `json:"timed_out"`
	Error      string `json:"error,omitempty"`
	DurationMs int64  `json:"duration_ms"`
}

// AIProviderValidationResult is the outcome of the full ACP validation run after a
// successful install recheck.
type AIProviderValidationResult struct {
	OK                     bool   `json:"ok"`
	Error                  string `json:"error,omitempty"`
	AuthenticationRequired bool   `json:"authentication_required,omitempty"`
}

// AIProviderInstallResult carries the full install attempt: every executed step's
// output, the post-install recheck, and the ACP validation result.
type AIProviderInstallResult struct {
	AIProviderID string                        `json:"ai_provider_id"`
	Steps        []AIProviderInstallStepResult `json:"steps"`
	// Installed is the unified install recheck after the steps ran. A zero
	// exit status with the binaries still missing from the backend PATH
	// leaves this false.
	Installed    bool                        `json:"installed"`
	InstallError string                      `json:"install_error,omitempty"`
	Validation   *AIProviderValidationResult `json:"validation,omitempty"`
}

type AIProviderInstallResponse struct {
	Code   int                      `json:"code"`
	Result *AIProviderInstallResult `json:"result"`
}
