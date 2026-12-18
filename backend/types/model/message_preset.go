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
	Messages      []MessagePreset `json:"messages"`
}

type MessagePresetsResponse struct {
	Code     int                 `json:"code"`
	Revision string              `json:"revision"`
	Config   MessagePresetConfig `json:"config"`
}

type SaveMessagePresetsRequest struct {
	Revision string          `json:"revision"`
	Messages []MessagePreset `json:"messages"`
}
