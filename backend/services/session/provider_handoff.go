package session

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/msgextra"
)

const (
	handoffMaxBytes        = 16 * 1024
	handoffMaxMessageBytes = 2 * 1024
	handoffMaxMessages     = 24
	handoffMaxPages        = 8
	handoffPageSize        = 32
)

// ProviderHandoffContext reads recent user and assistant text from prior
// sessions for the new provider's first prompt.
func ProviderHandoffContext(ctx context.Context, store TranscriptStore, target *model.Session, sessionIDs []string) (string, error) {
	index := slices.Index(sessionIDs, target.ID)
	if index < 0 {
		return "", fmt.Errorf("load conversation context: session %q is not indexed by job %q", target.ID, target.JobID)
	}

	var excerpts []string
	var before, boundary int64
	var hash string
	size := 0
history:
	for pages := 0; index > 0 && pages < handoffMaxPages; pages++ {
		sourceID := sessionIDs[index-1]
		page, err := store.LoadPage(ctx, target.AgentID, target.JobID, sourceID, before, boundary, hash, handoffPageSize)
		if err != nil {
			return "", fmt.Errorf("read prior messages from session %q: %w", sourceID, err)
		}
		for i := len(page.Messages) - 1; i >= 0; i-- {
			message := page.Messages[i]
			if message == nil || (message.Role != chatmessage.User && message.Role != chatmessage.Assistant) {
				continue
			}
			content := message.Content
			if original, ok := message.Extra[msgextra.KeyOriginalUserContent].(string); ok && message.Role == chatmessage.User {
				content = original
			}
			content = strings.TrimSpace(content)
			if content == "" {
				continue
			}
			if start := len(content) - handoffMaxMessageBytes; start > 0 {
				for !utf8.RuneStart(content[start]) {
					start++
				}
				content = "…" + content[start:]
			}
			excerpt := string(message.Role) + ": " + strconv.Quote(content)
			size += len(excerpt) + 1
			if size > handoffMaxBytes {
				break history
			}
			excerpts = append(excerpts, excerpt)
			if len(excerpts) == handoffMaxMessages {
				break history
			}
		}
		if page.HasMore {
			before, boundary, hash = page.StartOffset, page.BoundaryEndOffset, page.BoundaryHash
		} else {
			index--
			before, boundary, hash = 0, 0, ""
		}
	}
	slices.Reverse(excerpts)
	return strings.Join(excerpts, "\n"), nil
}
