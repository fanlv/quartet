package model

type PushMessageSummary struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	CreatedAt int64  `json:"createdAt"`
}

type PushMessage struct {
	PushMessageSummary
	Content string `json:"content"`
}

type PushMessagePage struct {
	Messages   []PushMessageSummary `json:"messages"`
	NextCursor string               `json:"nextCursor,omitempty"`
}

type PushMessageSendRequest struct {
	Title          string `json:"title,omitempty"`
	Content        string `json:"content"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
}

type PushMessageSendResponse struct {
	PushMessageSummary
	QueuedDevices int `json:"queuedDevices"`
}
