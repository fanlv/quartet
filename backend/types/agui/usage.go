package agui

import "github.com/fanlv/quartet/backend/types/chatmessage"

// PromptUsage is the provider-reported token consumption for one completed
// prompt invocation. Unlike OnTokenUsage, which is a live context-window
// gauge, these values are suitable for additive usage statistics. Optional ACP
// categories use pointers so an absent value is not confused with a reported
// zero.
type PromptUsage struct {
	InputTokens       int64
	OutputTokens      int64
	TotalTokens       int64
	CachedReadTokens  *int64
	CachedWriteTokens *int64
	ThoughtTokens     *int64
	Partial           bool
	Models            []PromptModelUsage
}

// PromptModelUsage contains disjoint token channels for a model used during
// the prompt. Output includes reasoning and Input excludes cached tokens.
type PromptModelUsage struct {
	ModelID    string
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Reasoning  int64
	CostUSD    float64
}

// PromptUsageHandler is an optional extension implemented by consumers that
// need end-of-prompt accounting. It is deliberately not embedded in
// EventHandler so existing runners and lightweight test handlers remain
// source-compatible when an AI Provider does not expose terminal usage.
type PromptUsageHandler interface {
	OnPromptUsage(PromptUsage) error
}

// RoundUsageReporter provides the interactive prompt's metrics once its output is closed.
type RoundUsageReporter interface {
	FinishRoundUsage() *chatmessage.RoundUsage
}
