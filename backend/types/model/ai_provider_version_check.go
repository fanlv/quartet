package model

// AIProviderVersionComponent is one versioned part of an AI Provider installation. NPM
// components carry both current and latest versions; binary components may
// only expose a current local version when no authoritative remote version
// source exists.
type AIProviderVersionComponent struct {
	Name            string `json:"name"`
	Kind            string `json:"kind"` // "npm" | "binary"
	CurrentVersion  string `json:"current_version,omitempty"`
	LatestVersion   string `json:"latest_version,omitempty"`
	UpdateAvailable bool   `json:"update_available"`
	Error           string `json:"error,omitempty"`
}

// AIProviderVersionInfo describes the resolved installation and the
// server-selected upgrade plan for it.
type AIProviderVersionInfo struct {
	AIProviderID        string                       `json:"ai_provider_id"`
	ExecutablePath      string                       `json:"executable_path,omitempty"`
	Components          []AIProviderVersionComponent `json:"components"`
	UpdateAvailable     bool                         `json:"update_available"`
	UpgradeSupported    bool                         `json:"upgrade_supported"`
	UpgradeCommands     []string                     `json:"upgrade_commands,omitempty"`
	UpgradeInstructions string                       `json:"upgrade_instructions,omitempty"`
}

type AIProviderVersionCheckResponse struct {
	Code        int                     `json:"code"`
	CheckedAt   int64                   `json:"checked_at"`
	AIProviders []AIProviderVersionInfo `json:"aiProviders"`
}
