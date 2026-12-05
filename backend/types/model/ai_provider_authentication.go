package model

// AIProviderAuthMethod is the authentication surface advertised by an ACP AI Provider.
// The generic authentication flow leaves credentials with the AI Provider or the
// ACP environment settings. Codex account profiles use a separate opt-in API.
type AIProviderAuthMethod struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	Type        string   `json:"type"`
	Command     string   `json:"command,omitempty"`
	Environment []string `json:"environment,omitempty"`
}

type AIProviderAuthRequest struct {
	Revision string `json:"revision"`
	MethodID string `json:"method_id"`
}

type AIProviderAuthLink struct {
	URL     string `json:"url"`
	Message string `json:"message,omitempty"`
}

type AIProviderAuthAttempt struct {
	ID           string               `json:"id"`
	AIProviderID string               `json:"ai_provider_id"`
	Revision     string               `json:"revision"`
	MethodID     string               `json:"method_id"`
	Status       string               `json:"status"`
	Output       string               `json:"output,omitempty"`
	Error        string               `json:"error,omitempty"`
	Links        []AIProviderAuthLink `json:"links,omitempty"`
	StartedAt    int64                `json:"started_at"`
	FinishedAt   int64                `json:"finished_at,omitempty"`
}

type AIProviderAuthResponse struct {
	Code         int                    `json:"code"`
	AIProviderID string                 `json:"ai_provider_id"`
	Revision     string                 `json:"revision"`
	Methods      []AIProviderAuthMethod `json:"methods"`
	Attempt      *AIProviderAuthAttempt `json:"attempt,omitempty"`
}
