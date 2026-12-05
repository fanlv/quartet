package model

// AIProviderRoleConfig identifies an AI Provider used by a one-shot role. The runtime
// definition is resolved from the AI Provider catalog when the role is executed.
// ModelID and ACPThoughtLevel override the CLI defaults when supported by the
// selected AI Provider.
type AIProviderRoleConfig struct {
	AIProviderID    string `json:"ai_provider_id"`
	ModelID         string `json:"model_id,omitempty"`
	ACPThoughtLevel string `json:"acp_thought_level,omitempty"`
}

// IMSessionAIProviderConfig is the ACP configuration used when an IM private chat
// creates or continues an interactive Job.
type IMSessionAIProviderConfig struct {
	AIProviderID    string `json:"ai_provider_id"`
	ModelID         string `json:"model_id,omitempty"`
	ACPMode         string `json:"acp_mode,omitempty"`
	ACPThoughtLevel string `json:"acp_thought_level,omitempty"`
}
