package model

const MessagePresetSchemaVersion = 1

type MessagePreset struct {
	ID           string `json:"id"`
	Name         string `json:"name,omitempty"`
	Content      string `json:"content"`
	AIProviderID string `json:"aiProviderId,omitempty"`
	ModelID      string `json:"modelId,omitempty"`
	ThoughtLevel string `json:"thoughtLevel,omitempty"`
}

type MessagePresetConfig struct {
	SchemaVersion int             `json:"schemaVersion"`
	AgentID       string          `json:"agentId,omitempty"`
	AgentTitle    string          `json:"agentTitle,omitempty"`
	AgentWorkdir  string          `json:"agentWorkdir,omitempty"`
	Messages      []MessagePreset `json:"messages"`
}

type MessagePresetScopeResponse struct {
	Code     int                 `json:"code"`
	Revision string              `json:"revision"`
	Config   MessagePresetConfig `json:"config"`
}

type MessagePresetLoadError struct {
	Scope string `json:"scope"`
	File  string `json:"file"`
	Error string `json:"error"`
}

type EffectiveMessagePresetsResponse struct {
	Code    int                      `json:"code"`
	AgentID string                   `json:"agentId"`
	Project []MessagePreset          `json:"project"`
	Global  []MessagePreset          `json:"global"`
	Errors  []MessagePresetLoadError `json:"errors,omitempty"`
}

type SaveMessagePresetScopeRequest struct {
	Revision string          `json:"revision"`
	Messages []MessagePreset `json:"messages"`
}

type OrphanMessagePreset struct {
	Revision string              `json:"revision"`
	Config   MessagePresetConfig `json:"config"`
}

type ListOrphanMessagePresetsResponse struct {
	Code    int                      `json:"code"`
	Configs []OrphanMessagePreset    `json:"configs"`
	Errors  []MessagePresetLoadError `json:"errors,omitempty"`
}

type RebindMessagePresetRequest struct {
	Revision      string `json:"revision"`
	TargetAgentID string `json:"targetAgentId"`
}
