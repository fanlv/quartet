package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/msgextra"
)

type groupChatMessage struct {
	model.HistoryMessage
	JobID        string                 `json:"jobId"`
	SessionID    string                 `json:"sessionId"`
	AgentID      string                 `json:"agentId"`
	Workdir      string                 `json:"workdir"`
	Title        string                 `json:"title"`
	Agent        model.JobAgentIdentity `json:"agent"`
	AIProviderID string                 `json:"aiProviderId,omitempty"`
	ModelID      string                 `json:"modelId,omitempty"`
	ThoughtLevel string                 `json:"thoughtLevel,omitempty"`
	QuestionID   string                 `json:"questionId,omitempty"`
	Question     string                 `json:"question,omitempty"`
	ReplyTo      string                 `json:"replyTo,omitempty"`
	Quote        string                 `json:"quote,omitempty"`
	State        string                 `json:"state,omitempty"`
	Error        string                 `json:"error,omitempty"`
	Timestamp    int64                  `json:"timestamp"`
	Activity     []groupChatActivity    `json:"activity,omitempty"`
	References   []string               `json:"references,omitempty"`
	Replying     bool                   `json:"replying,omitempty"`

	ReplyToSessionID string `json:"replyToSessionId,omitempty"`
}

type groupChatPage struct {
	Messages        []groupChatMessage         `json:"messages"`
	NextCursor      string                     `json:"nextCursor"`
	Revision        string                     `json:"revision"`
	Unchanged       bool                       `json:"unchanged,omitempty"`
	RunningSessions []model.RunningChatSession `json:"runningSessions,omitempty"`
	ServerTime      int64                      `json:"serverTime"`
}

type groupChatQuestionKey struct {
	sessionID string
	messageID string
}

func groupChatKey(job *model.Job) string {
	return fmt.Sprintf("%019d/%s", job.UpdatedAt.UnixNano(), job.ID)
}

func (h *Handler) GroupChat(ctx context.Context, c *app.RequestContext) {
	if jobID := string(c.Query("runningJobId")); jobID != "" {
		h.groupChatRunningReply(ctx, c, jobID)
		return
	}
	before := string(c.Query("before"))
	jobs := slices.DeleteFunc(h.jobService.ListGroupChatJobs(), func(job *model.Job) bool {
		return (len(job.SessionIDs) == 0 && len(job.MessageQueue) == 0 && job.Status == model.JobStatusPending) ||
			(before != "" && groupChatKey(job) >= before)
	})
	slices.SortFunc(jobs, func(a, b *model.Job) int {
		if order := b.UpdatedAt.Compare(a.UpdatedAt); order != 0 {
			return order
		}
		return strings.Compare(b.ID, a.ID)
	})
	const pageSize = 20
	next := ""
	if len(jobs) > pageSize {
		jobs = jobs[:pageSize]
		next = groupChatKey(jobs[len(jobs)-1])
	}
	page := groupChatPage{Messages: make([]groupChatMessage, 0), NextCursor: next}
	type eventRange struct{ start, tail uint64 }
	events := make([]eventRange, len(jobs))
	revision := sha256.New()
	fmt.Fprintf(revision, "%s\n", next)
	if before == "" {
		page.RunningSessions = h.runningChatSessions()
		if err := json.NewEncoder(revision).Encode(page.RunningSessions); err != nil {
			httputil.InternalError(c, err.Error())
			return
		}
	}
	for i, job := range jobs {
		if h.agents != nil && job.Agent.ID != "" {
			if entry, err := h.agents.Read(job.Agent.ID); err == nil {
				job.Agent.Deleted = entry.Config.Deleted
			}
		}
		events[i] = eventRange{h.jobService.SnapshotSeq(job.ID), h.jobService.BufferStats(job.ID).NextSeq}
		fmt.Fprintf(revision, "%s:%s:%d:%t:%d:%d\n", groupChatKey(job), job.Status,
			job.MessageQueueVersion, job.Agent.Deleted, events[i].start, events[i].tail)
	}
	page.Revision = hex.EncodeToString(revision.Sum(nil))
	c.Header("Cache-Control", "no-store")
	if page.Revision == string(c.Query("revision")) {
		page.Unchanged = true
		page.RunningSessions = nil
		page.ServerTime = time.Now().UnixMilli()
		c.JSON(http.StatusOK, page)
		return
	}
	for i, job := range jobs {
		// Read the bounded live suffix first. If the turn finishes during the
		// snapshot, the subsequent transcript read already contains the flush.
		run := h.groupChatLiveRun(ctx, job.ID, events[i].start, events[i].tail)
		rows, err := h.groupChatJobMessages(ctx, job, run)
		if err != nil {
			httputil.InternalError(c, err.Error())
			return
		}
		page.Messages = append(page.Messages, rows...)
	}

	slices.SortStableFunc(page.Messages, func(a, b groupChatMessage) int {
		switch {
		case a.Timestamp < b.Timestamp:
			return -1
		case a.Timestamp > b.Timestamp:
			return 1
		case a.Role != b.Role:
			if a.Role == model.MessageRoleUser {
				return -1
			}
			return 1
		default:
			return strings.Compare(a.ID, b.ID)
		}
	})
	page.ServerTime = time.Now().UnixMilli()
	c.JSON(http.StatusOK, page)
}

func (h *Handler) groupChatRunningReply(ctx context.Context, c *app.RequestContext, jobID string) {
	page := groupChatPage{Messages: make([]groupChatMessage, 0)}
	c.Header("Cache-Control", "no-store")
	job, ok := h.jobService.Get(jobID)
	if ok && !job.Deleted && job.Mode == model.JobModeInteractive && job.Status == model.JobStatusRunning {
		start, tail := h.jobService.SnapshotSeq(jobID), h.jobService.BufferStats(jobID).NextSeq
		if run := h.groupChatLiveRun(ctx, jobID, start, tail); run != nil {
			job.SessionIDs = []string{run.sessionID}
			rows, err := h.groupChatJobMessages(ctx, job, run)
			if err != nil {
				httputil.InternalError(c, err.Error())
				return
			}
			for _, row := range rows {
				if row.SessionID == run.sessionID && row.State == "streaming" {
					page.Messages = append(page.Messages, row)
				}
			}
		}
	}
	page.ServerTime = time.Now().UnixMilli()
	c.JSON(http.StatusOK, page)
}

func (h *Handler) runningChatSessions() []model.RunningChatSession {
	sessions := h.jobService.ListRunningChatSessions()
	for i := range sessions {
		run := &sessions[i]
		if h.agents != nil && run.Agent.Name == "" {
			if agent, err := h.agents.Read(run.AgentID); err == nil {
				run.Agent = agent.Identity()
			}
		}
	}
	return sessions
}

func (h *Handler) groupChatJobMessages(ctx context.Context, job *model.Job, run *groupChatRun) ([]groupChatMessage, error) {
	agent := job.Agent
	if h.agents != nil && agent.ID == "" {
		if entry, err := h.agents.Read(job.AgentID); err == nil {
			agent = entry.Identity()
			agent.Deleted = entry.Config.Deleted
		}
	}
	base := groupChatMessage{JobID: job.ID, AgentID: job.AgentID, Workdir: job.Workdir, Title: job.Title, Agent: agent}
	bases := make(map[string]groupChatMessage)
	sessionIDs := job.SessionIDs
	if run != nil && !slices.Contains(sessionIDs, run.sessionID) {
		sessionIDs = append(slices.Clone(sessionIDs), run.sessionID)
	}
	var rows []groupChatMessage
	var rounds []*groupChatRound
	userIndex := make(map[groupChatQuestionKey]int)
	roundByQuestion := make(map[groupChatQuestionKey]*groupChatRound)
	latestQuestion := make(map[string]string)
	createdAt := job.CreatedAt.UnixMilli()
	for _, sessionID := range sessionIDs {
		sessionBase := base
		sessionBase.SessionID = sessionID
		if session, ok := h.lookupSession(sessionID); ok {
			sessionBase.Workdir = firstNonEmptyString(session.Workdir, base.Workdir)
			sessionBase.AIProviderID = firstNonEmptyString(session.AIProviderID, session.Type)
			sessionBase.ModelID = session.ModelID
			sessionBase.ThoughtLevel = session.ACPThoughtLevel
		}
		bases[sessionID] = sessionBase

		// A job page contains complete turns. A raw-row limit can bisect
		// one long tool-heavy turn and discard the user message that owns it.
		history, err := h.transcriptStore.Load(ctx, job.AgentID, job.ID, sessionID)
		if err != nil {
			return nil, fmt.Errorf("read group chat session %s: %w", sessionID, err)
		}
		var round *groupChatRound
		var projected []model.HistoryMessage
		for i, stored := range history {
			if stored.RoundUsage != nil {
				if round != nil {
					round.row.RoundUsage = stored.RoundUsage
				}
				continue
			}
			projected = appendHistoryMessage(projected[:0], stored, sessionID, int64(i))
			if stored.Role == chatmessage.User {
				row := sessionBase
				row.HistoryMessage = projected[len(projected)-1]
				row.Timestamp = row.StartedAt
				if row.Timestamp <= 0 {
					row.Timestamp = createdAt
				}
				row.ReplyTo, _ = stored.Extra[msgextra.KeyReplyTo].(string)
				row.ReplyToSessionID, _ = stored.Extra[msgextra.KeyReplyToSessionID].(string)
				row.Quote, _ = stored.Extra[msgextra.KeyQuote].(string)
				key := groupChatQuestionKey{sessionID, row.ID}
				if _, exists := userIndex[key]; !exists {
					userIndex[key] = len(rows)
					rows = append(rows, row)
				}
				round = newGroupChatRound(sessionBase, row)
				rounds = append(rounds, round)
				roundByQuestion[key] = round
				latestQuestion[sessionID] = row.ID
				continue
			}
			if len(projected) == 0 {
				continue
			}
			if round == nil {
				round = newGroupChatRound(sessionBase, groupChatMessage{Timestamp: createdAt})
				rounds = append(rounds, round)
			}
			for _, msg := range projected {
				round.addHistory(msg)
			}
		}
	}

	activeQuestion := ""
	for _, item := range job.MessageQueue {
		sessionID := item.SessionID
		if run != nil && item.ID == run.questionID {
			sessionID = run.sessionID
		}
		if sessionID == "" && len(sessionIDs) > 0 {
			latest := bases[sessionIDs[len(sessionIDs)-1]]
			if item.AIProviderID == "" || latest.AIProviderID == item.AIProviderID {
				sessionID = latest.SessionID
			}
		}
		if item.State == model.QueuedMessageStateProcessing && run != nil && sessionID == run.sessionID {
			activeQuestion = item.ID
		}
		for i, input := range item.Messages {
			id := item.ID
			if i > 0 {
				id = fmt.Sprintf("%s:%d", id, i)
			}
			state := string(item.State)
			if item.State != model.QueuedMessageStateProcessing && job.MessageQueuePaused && item.Error == "" {
				state = "paused"
			}
			key := groupChatQuestionKey{sessionID, id}
			if pos, ok := userIndex[key]; ok {
				rows[pos].State, rows[pos].Error = state, item.Error
				continue
			}
			row, found := bases[sessionID]
			if !found {
				row = base
				row.SessionID = sessionID
			}
			row.ID, row.Role, row.Content = id, model.MessageRoleUser, input.Content
			row.Timestamp, row.StartedAt = item.CreatedAt, item.CreatedAt
			row.ReplyTo, row.Quote = input.ReplyTo, input.Quote
			row.ReplyToSessionID = input.ReplyToSessionID
			if item.AIProviderID != "" {
				row.AIProviderID = item.AIProviderID
			}
			if item.ModelID != "" {
				row.ModelID = item.ModelID
			}
			if item.ACPThoughtLevel != "" {
				row.ThoughtLevel = item.ACPThoughtLevel
			}
			row.FileAttachments, row.ImageUrls = input.FileAttachments, input.ImageUrls
			row.State, row.Error = state, item.Error
			userIndex[key] = len(rows)
			rows = append(rows, row)
		}
	}
	if job.Progress != nil && job.Progress.LastError != "" && job.Status == model.JobStatusFailed {
		for i := len(rows) - 1; i >= 0; i-- {
			if rows[i].State == "" {
				rows[i].State, rows[i].Error = "failed", job.Progress.LastError
				break
			}
		}
	}

	if run != nil {
		questionID := firstNonEmptyString(run.questionID, activeQuestion, latestQuestion[run.sessionID])
		key := groupChatQuestionKey{run.sessionID, questionID}
		round := roundByQuestion[key]
		if round == nil {
			question := groupChatMessage{Timestamp: createdAt}
			if idx, ok := userIndex[key]; ok {
				question = rows[idx]
			}
			round = newGroupChatRound(bases[run.sessionID], question)
			rounds = append(rounds, round)
		}
		round.mergeRun(run)
	}
	for _, round := range rounds {
		if row, ok := round.reply(); ok {
			rows = append(rows, row)
		}
	}
	return rows, nil
}

var groupChatFileLink = regexp.MustCompile(`\[([#@](?:\\.|[^\[\]\\\n])*)\]\(file://[^\s()]+\)`)

func chatExcerpt(content string) string {
	content = groupChatFileLink.ReplaceAllString(content, "$1")
	runes := []rune(content)
	if len(runes) > 180 {
		return string(runes[:180]) + "…"
	}
	return content
}
