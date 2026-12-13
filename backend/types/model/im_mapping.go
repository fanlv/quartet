package model

// IMJobMapping binds one external chat to its current Quartet agent and
// Job. It is a domain model shared by the IM service and persistence layer.
type IMJobMapping struct {
	Platform string `json:"platform"`
	ChatID   string `json:"chatId"`
	AgentID  string `json:"agentId"`
	JobID    string `json:"jobId"`
}
