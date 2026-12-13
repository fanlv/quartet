package model

import "time"

// AgentConfig contains the portable part of an Agent. The work directory
// belongs to the backend that runs the Agent and is stored separately.
type AgentConfig struct {
	ID                  string    `json:"id"`
	Version             uint64    `json:"version"`
	Name                string    `json:"name"`
	Description         string    `json:"description,omitempty"`
	DefaultAIProvider   string    `json:"defaultAIProvider,omitempty"`
	DefaultModel        string    `json:"defaultModel,omitempty"`
	DefaultThoughtLevel string    `json:"defaultThoughtLevel,omitempty"`
	Color               string    `json:"color,omitempty"`
	Favorite            bool      `json:"favorite,omitempty"`
	SortOrder           int       `json:"sortOrder,omitempty"`
	InstructionsAsset   string    `json:"instructionsAsset,omitempty"`
	AvatarAsset         string    `json:"avatarAsset,omitempty"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
	Deleted             bool      `json:"deleted,omitempty"`
}

type AgentDirectory struct {
	Workdir string `json:"workdir"`
	Version uint64 `json:"version"`
}

// AgentSettingsRequest also serves as a patch. On creation, Title is required.
// A present empty string clears an optional field or removes an uploaded avatar.
type AgentSettingsRequest struct {
	ExpectedVersion     uint64  `json:"expectedVersion,omitempty"`
	Title               *string `json:"title,omitempty"`
	Description         *string `json:"description,omitempty"`
	Workdir             *string `json:"workdir,omitempty"`
	DefaultAIProvider   *string `json:"defaultAIProvider,omitempty"`
	DefaultModel        *string `json:"defaultModel,omitempty"`
	DefaultThoughtLevel *string `json:"defaultThoughtLevel,omitempty"`
	Instructions        *string `json:"instructions,omitempty"`
	AvatarBase64        *string `json:"avatarBase64,omitempty"`
}

type AgentSettingsResponse struct {
	WorkspaceInfo
	Instructions string `json:"instructions"`
}

type ListAgentsResponse struct {
	Agents   []WorkspaceInfo `json:"agents"`
	Warnings []string        `json:"warnings,omitempty"`
}

type JobAgentIdentity struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Color     string `json:"color,omitempty"`
	AvatarURL string `json:"avatarUrl,omitempty"`
	Deleted   bool   `json:"deleted,omitempty"`
}
