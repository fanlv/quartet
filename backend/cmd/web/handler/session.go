package handler

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/tokenizer"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/msgextra"
)

const (
	defaultMessagePageSize = 80
	maxMessagePageSize     = 200
)

type messagePageCursor struct {
	BeforeOffset      int64  `json:"beforeOffset"`
	BoundaryEndOffset int64  `json:"boundaryEndOffset"`
	BoundaryHash      string `json:"boundaryHash"`
}

func (h *Handler) GetSessionMessages(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	sessionID := c.Param("sessionId")
	if sessionID == "" {
		httputil.BadRequest(c, "sessionId is required")
		return
	}

	s, _, ok := h.getSessionByID(sessionID)
	if !ok {
		// Session service may have been evicted from memory (idle timeout or
		// job completion). Try to find the owning job and reload from disk.
		s, ok = h.reloadSessionByID(sessionID)
		if !ok {
			httputil.NotFound(c, "session not found")
			return
		}
	}

	j, jok := h.jobService.Get(s.JobID)
	if !jok {
		httputil.NotFound(c, "job not found for session")
		return
	}

	// The UI opts into reverse pagination with paged=true. Keeping the legacy
	// no-query behaviour full-history avoids changing internal/debug callers in
	// the same release while both shipped clients move to the paged contract.
	paged := strings.EqualFold(strings.TrimSpace(string(c.Query("paged"))), "true")
	var chatMessages []*chatmessage.Message
	var sourceOffsets []int64
	var pageInfo *model.MessagePageInfo
	if paged {
		limit := defaultMessagePageSize
		if raw := strings.TrimSpace(string(c.Query("limit"))); raw != "" {
			parsed, parseErr := strconv.Atoi(raw)
			if parseErr != nil || parsed <= 0 || parsed > maxMessagePageSize {
				httputil.BadRequest(c, fmt.Sprintf("limit must be an integer between 1 and %d", maxMessagePageSize))
				return
			}
			limit = parsed
		}

		var cursor messagePageCursor
		if raw := strings.TrimSpace(string(c.Query("before"))); raw != "" {
			decoded, decodeErr := base64.RawURLEncoding.DecodeString(raw)
			if decodeErr != nil || json.Unmarshal(decoded, &cursor) != nil ||
				cursor.BeforeOffset <= 0 || cursor.BoundaryEndOffset <= cursor.BeforeOffset || cursor.BoundaryHash == "" {
				httputil.BadRequest(c, "invalid message page cursor")
				return
			}
		}
		page, loadErr := h.transcriptStore.LoadPage(
			ctx, j.AgentID, s.JobID, sessionID,
			cursor.BeforeOffset, cursor.BoundaryEndOffset, cursor.BoundaryHash, limit,
		)
		if loadErr != nil {
			if errors.Is(loadErr, repository.ErrMessagePageChanged) {
				httputil.Conflict(c, loadErr.Error())
			} else {
				httputil.InternalError(c, loadErr.Error())
			}
			return
		}
		chatMessages = page.Messages
		sourceOffsets = page.Offsets
		pageInfo = &model.MessagePageInfo{HasMoreBefore: page.HasMore}
		if page.HasMore {
			nextCursor, marshalErr := json.Marshal(messagePageCursor{
				BeforeOffset: page.StartOffset, BoundaryEndOffset: page.BoundaryEndOffset, BoundaryHash: page.BoundaryHash,
			})
			if marshalErr != nil {
				httputil.InternalError(c, marshalErr.Error())
				return
			}
			pageInfo.BeforeCursor = base64.RawURLEncoding.EncodeToString(nextCursor)
		}
	} else {
		var err error
		chatMessages, err = h.transcriptStore.Load(ctx, j.AgentID, s.JobID, sessionID)
		if err != nil {
			httputil.InternalError(c, err.Error())
			return
		}
	}

	messages := make([]model.HistoryMessage, 0, len(chatMessages))

	publicJob, isPublic := getPublicJob(c)
	for i, msg := range chatMessages {
		if usage := msg.RoundUsage; usage != nil {
			if !isPublic {
				messages = append(messages, model.HistoryMessage{
					ID: usage.ID, Role: model.MessageRoleAssistant,
					StartedAt: usage.FinishedAt, RoundUsage: usage,
				})
			}
			continue
		}
		fallbackPosition := int64(i)
		if len(sourceOffsets) == len(chatMessages) {
			fallbackPosition = sourceOffsets[i]
		}
		messages = appendHistoryMessage(messages, msg, sessionID, fallbackPosition)
	}

	var tokenUsage *model.TokenUsage
	if !paged {
		tokens := tokenizer.MessagesTokenCounter(ctx, chatMessages)
		tokenUsage = &model.TokenUsage{TotalTokens: tokens, Estimated: true}
	}

	resp := model.GetMessagesResponse{
		ModelID:         s.ModelID,
		Type:            s.Type,
		Messages:        messages,
		TokenUsage:      tokenUsage,
		Workdir:         s.Workdir,
		ACPMode:         s.ACPMode,
		ACPThoughtLevel: s.ACPThoughtLevel,
		Page:            pageInfo,
	}
	// Public share responses carry the minimal display projection of the
	// AI Provider this session references so the read-only share page can render
	// renamed / deleted AI Providers without any catalog access of its own.
	if isPublic {
		c.JSON(http.StatusOK, model.PublicGetMessagesResponse{
			Type:        s.Type,
			Messages:    messages,
			AIProviders: h.resolvePublicAIProviders(ctx, []string{s.Type}, publicJob.ID),
			Page:        pageInfo,
		})
		return
	}
	c.JSON(http.StatusOK, resp)
}

// appendHistoryMessage projects a stored transcript record into the rows used
// by the Session view. The group feed uses the same attachment and tool metadata.
func appendHistoryMessage(messages []model.HistoryMessage, msg *chatmessage.Message, sessionID string, fallbackPosition int64) []model.HistoryMessage {
	if msg.Role == chatmessage.System {
		return messages
	}

	content := msg.Content
	var imageUrls []string
	var fileAttachments []model.FileAttachment

	// Extract text content and image URLs from UserInputMultiContent (multimodal user input)
	if len(msg.UserInputMultiContent) > 0 {
		var textParts []string
		for _, part := range msg.UserInputMultiContent {
			switch part.Type {
			case chatmessage.TextPart:
				if part.Text != "" {
					textParts = append(textParts, part.Text)
				}
			case chatmessage.ImagePart:
				if part.Image != nil {
					if lp, ok := part.Image.Extra[msgextra.KeyLocalPath].(string); ok && lp != "" {
						imageUrls = append(imageUrls, lp)
					} else if part.Image.URL != nil && *part.Image.URL != "" {
						imageUrls = append(imageUrls, *part.Image.URL)
					} else if part.Image.Base64Data != nil && *part.Image.Base64Data != "" {
						mimeType := part.Image.MIMEType
						if mimeType == "" {
							mimeType = "image/png"
						}
						imageUrls = append(imageUrls, fmt.Sprintf("data:%s;base64,%s", mimeType, *part.Image.Base64Data))
					}
				}
			case chatmessage.FilePart:
				if part.File != nil {
					path := ""
					if lp, ok := part.File.Extra[msgextra.KeyLocalPath].(string); ok {
						path = lp
					} else if part.File.URL != nil {
						path = *part.File.URL
					}
					if path != "" {
						fileAttachments = append(fileAttachments, model.FileAttachment{
							Path: path, Name: part.File.Name, MIMEType: part.File.MIMEType,
							Size: toInt64(part.File.Extra[msgextra.KeyFileSize]),
						})
					}
				}
			}
		}
		if len(textParts) > 0 {
			content = strings.Join(textParts, "\n")
		}
	} else if msg.Role == chatmessage.User {
		content, imageUrls = extractHistoryLocalImageURLs(content)
	}
	if msg.Extra != nil {
		if rawAttachments, ok := msg.Extra[msgextra.KeyFileAttachments]; ok {
			fileAttachments = decodeHistoryFileAttachments(rawAttachments)
		}
		if original, ok := msg.Extra[msgextra.KeyOriginalUserContent].(string); ok {
			content = original
		} else {
			content = stripAttachmentPromptPrefix(content, fileAttachments)
		}
	}

	historyMsg := model.HistoryMessage{
		ID:               fmt.Sprintf("%s:msg_%d", sessionID, fallbackPosition),
		Role:             model.MessageRole(msg.Role),
		Content:          content,
		ReasoningContent: msg.ReasoningContent,
		ImageUrls:        imageUrls,
		FileAttachments:  fileAttachments,
	}

	// Prefer the stable SSE message ID stored during persistence so that
	// the frontend can correlate history entries with live SSE events.
	if msg.Extra != nil {
		if mid, ok := msg.Extra[msgextra.KeyMsgID].(string); ok && mid != "" {
			historyMsg.ID = mid
		}
	}

	// Duration timestamps from Extra
	if msg.Extra != nil {
		if v, ok := msg.Extra[msgextra.KeyStartedAt]; ok {
			historyMsg.StartedAt = toInt64(v)
		}
		if v, ok := msg.Extra[msgextra.KeyFinishedAt]; ok {
			historyMsg.FinishedAt = toInt64(v)
		}
		if v, ok := msg.Extra[msgextra.KeyThoughtStartedAt]; ok {
			historyMsg.ThoughtStartedAt = toInt64(v)
		}
		if v, ok := msg.Extra[msgextra.KeyThoughtFinishedAt]; ok {
			historyMsg.ThoughtFinishedAt = toInt64(v)
		}
	}

	// If the message has a separate thought SSE ID, emit the thought as
	// its own history entry so the frontend can correlate both SSE
	// messages (thought + content) with their history counterparts.
	// The thought entry carries the thinking time window so the UI can
	// render the duration badge on history replay.
	if msg.Extra != nil {
		if tid, ok := msg.Extra[msgextra.KeyThoughtMsgID].(string); ok && tid != "" && msg.ReasoningContent != "" {
			thoughtMsg := model.HistoryMessage{
				ID:                tid,
				Role:              model.MessageRole(msg.Role),
				ReasoningContent:  msg.ReasoningContent,
				IsThinking:        true,
				StartedAt:         historyMsg.ThoughtStartedAt,
				ThoughtStartedAt:  historyMsg.ThoughtStartedAt,
				ThoughtFinishedAt: historyMsg.ThoughtFinishedAt,
			}
			messages = append(messages, thoughtMsg)
			// Remove reasoning from the main entry since it's now separate.
			historyMsg.ReasoningContent = ""
		}
	}

	if msg.Extra != nil {
		if v, ok := msg.Extra[msgextra.KeyShellOutput]; ok {
			if b, ok := v.(bool); ok && b {
				historyMsg.IsShellOutput = true
			}
		}
	}

	if msg.ToolCallID != "" {
		historyMsg.ToolCallID = msg.ToolCallID
		// The round builder prefixes failed tool results with
		// msgextra.FailedPrefix on disk so the LLM sees the failure in
		// subsequent rounds. Surface that as a structured flag here
		// so the frontend can render the error badge without parsing
		// the content itself. Placeholder messages (distinct prefix
		// "[placeholder]") are NOT failed; they get their own
		// Placeholder flag below.
		if strings.HasPrefix(content, msgextra.FailedPrefix) {
			historyMsg.Failed = true
		}

		// Placeholder tool results were synthesised by the round
		// builder when a round flushed without a real tool result —
		// typically because the run was cancelled / interrupted, or
		// because a later message superseded an incomplete round.
		// The client would otherwise paint these as green
		// "Completed" bubbles on reload (content doesn't match
		// "[failed]", and the post-load sweep forces every
		// Processing tool to Success), contradicting what the user
		// last saw before the interruption. Surface the placeholder
		// flag + reason so the UI can render them with a distinct
		// "incomplete" state.
		if msg.Extra != nil {
			if v, ok := msg.Extra[msgextra.KeyPlaceholderToolResult]; ok {
				if b, ok := v.(bool); ok && b {
					historyMsg.Placeholder = true
					historyMsg.PlaceholderReason = strings.TrimSpace(
						strings.TrimPrefix(content, msgextra.PlaceholderPrefix),
					)
				}
			}
		}
	}

	if len(msg.ToolCalls) > 0 {
		historyMsg.ToolCalls = make([]model.ToolCallInfo, len(msg.ToolCalls))
		for j, tc := range msg.ToolCalls {
			historyMsg.ToolCalls[j] = model.ToolCallInfo{
				ID:        tc.ID,
				Name:      tc.Function.Name,
				Arguments: tc.Function.Arguments,
			}
		}
	}

	return append(messages, historyMsg)
}

// GetSessionTokenUsage keeps the full-history token scan off the paged message
// critical path. Clients request it after the latest page is already visible.
func (h *Handler) GetSessionTokenUsage(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	sessionID := c.Param("sessionId")
	if sessionID == "" {
		httputil.BadRequest(c, "sessionId is required")
		return
	}
	s, _, ok := h.getSessionByID(sessionID)
	if !ok {
		s, ok = h.reloadSessionByID(sessionID)
		if !ok {
			httputil.NotFound(c, "session not found")
			return
		}
	}
	j, ok := h.jobService.Get(s.JobID)
	if !ok {
		httputil.NotFound(c, "job not found for session")
		return
	}
	chatMessages, err := h.transcriptStore.Load(ctx, j.AgentID, s.JobID, sessionID)
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, model.SessionTokenUsageResponse{
		TokenUsage: model.TokenUsage{
			TotalTokens: tokenizer.MessagesTokenCounter(ctx, chatMessages),
			Estimated:   true,
		},
	})
}

func decodeHistoryFileAttachments(value any) []model.FileAttachment {
	if value == nil {
		return nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	var attachments []model.FileAttachment
	if err := json.Unmarshal(data, &attachments); err != nil {
		return nil
	}
	return attachments
}

func stripAttachmentPromptPrefix(content string, attachments []model.FileAttachment) string {
	if content == "" || len(attachments) == 0 {
		return content
	}
	remaining := content
	for _, attachment := range attachments {
		line := model.RequestMessage{FileAttachments: []model.FileAttachment{attachment}}.FileAttachmentPromptPrefix()
		if !strings.HasPrefix(remaining, line) {
			return content
		}
		remaining = strings.TrimPrefix(remaining, line)
	}
	return remaining
}

// extractHistoryLocalImageURLs reconstructs imageUrls from the leading markdown
// image lines Quartet prepends to persisted user messages. Parsing whole prefix
// lines (instead of stopping at the first ')') preserves valid POSIX paths that
// contain parentheses and avoids stripping user-authored inline markdown later
// in the message. Remote / placeholder / relative tags remain visible text.
func extractHistoryLocalImageURLs(content string) (string, []string) {
	if content == "" {
		return "", nil
	}

	lines := strings.Split(content, "\n")
	cleanedLines := make([]string, 0, len(lines))
	imageUrls := make([]string, 0)
	readingImagePrefix := true
	const prefix = "![image]("
	for _, line := range lines {
		if readingImagePrefix && strings.HasPrefix(line, prefix) && strings.HasSuffix(line, ")") {
			path := line[len(prefix) : len(line)-1]
			if filepath.IsAbs(path) {
				imageUrls = append(imageUrls, path)
				continue
			}
		}

		readingImagePrefix = false
		cleanedLines = append(cleanedLines, line)
	}

	return strings.Join(cleanedLines, "\n"), imageUrls
}

// toInt64 extracts an int64 from a value that may be stored as float64
// (JSON round-trip via map[string]any) or as int64 (in-memory).
func toInt64(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case float64:
		return int64(n)
	case int:
		return int64(n)
	default:
		return 0
	}
}
