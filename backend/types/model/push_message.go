package model

type PushMessageSummary struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	CreatedAt int64  `json:"createdAt"`
	ReadAt    int64  `json:"readAt,omitempty"`
}

type PushMessage struct {
	PushMessageSummary
	Code    int                  `json:"code"`
	Content string               `json:"content"`
	Outline []PushMessageHeading `json:"outline,omitempty"`
}

type PushMessageHeading struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Level int    `json:"level"`
}

type PushMessagePage struct {
	Code       int                  `json:"code"`
	Messages   []PushMessageSummary `json:"messages"`
	NextCursor string               `json:"nextCursor,omitempty"`
}

type PushMessageReadRequest struct {
	CreatedAt int64 `json:"createdAt"`
	ReadAt    int64 `json:"readAt"`
}

type PushMessageReadResponse struct {
	Code   int   `json:"code"`
	ReadAt int64 `json:"readAt"`
}

type PushMessageSendRequest struct {
	Title          string `json:"title,omitempty"`
	Content        string `json:"content"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
}

type PushMessageSendResponse struct {
	PushMessageSummary
	Code          int `json:"code"`
	QueuedDevices int `json:"queuedDevices"`
}
