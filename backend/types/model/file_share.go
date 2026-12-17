package model

type FileShareTarget struct {
	Path        string                 `json:"path,omitempty"`
	PushMessage PushMessageShareTarget `json:"pushMessage,omitzero"`
}

type PushMessageShareTarget struct {
	UserID    string `json:"userId"`
	ID        string `json:"id"`
	CreatedAt int64  `json:"createdAt"`
}

// FileShare is the durable token binding used by public file previews.
type FileShare struct {
	FileShareTarget
	Token     string `json:"token"`
	CreatedAt int64  `json:"createdAt"`
}
