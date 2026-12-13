package handler

import (
	"context"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/types/model"
)

type groupChatActivity struct {
	ID                string               `json:"id"`
	Kind              string               `json:"kind"`
	Content           string               `json:"content"`
	StartedAt         int64                `json:"startedAt,omitempty"`
	FinishedAt        int64                `json:"finishedAt,omitempty"`
	InProgress        bool                 `json:"inProgress,omitempty"`
	ToolCallName      string               `json:"toolCallName,omitempty"`
	ToolCallArgs      string               `json:"toolCallArgs,omitempty"`
	ToolCallStatus    model.ToolCallStatus `json:"toolCallStatus,omitempty"`
	PlaceholderReason string               `json:"placeholderReason,omitempty"`
}

type groupChatPart struct {
	groupChatActivity
	deltas []string
	args   []string
}

func (p *groupChatPart) activity() groupChatActivity {
	activity := p.groupChatActivity
	activity.Content += strings.Join(p.deltas, "")
	activity.ToolCallArgs += strings.Join(p.args, "")
	return activity
}

type groupChatParts struct {
	ordered []*groupChatPart
	byID    map[string]*groupChatPart
}

func (p *groupChatParts) get(kind, id string, start int64) *groupChatPart {
	key := kind + ":" + id
	if part := p.byID[key]; part != nil {
		return part
	}
	if p.byID == nil {
		p.byID = make(map[string]*groupChatPart)
	}
	part := &groupChatPart{groupChatActivity: groupChatActivity{ID: id, Kind: kind, StartedAt: start}}
	p.byID[key] = part
	p.ordered = append(p.ordered, part)
	return part
}

type groupChatRound struct {
	row       groupChatMessage
	parts     groupChatParts
	startedAt int64
}

func newGroupChatRound(base, question groupChatMessage) *groupChatRound {
	base.ID = "reply:" + base.SessionID + ":" + question.ID
	base.Role = model.MessageRoleAssistant
	base.QuestionID, base.Question = question.ID, chatExcerpt(question.Content)
	base.Timestamp = question.Timestamp
	return &groupChatRound{row: base}
}

func (r *groupChatRound) addHistory(msg model.HistoryMessage) {
	switch msg.Role {
	case model.MessageRoleAssistant:
		if msg.IsThinking || msg.ReasoningContent != "" {
			id := msg.ID
			if !msg.IsThinking {
				id += ":thought"
			}
			thought := r.parts.get("thought", id, firstChatTime(msg.ThoughtStartedAt, msg.StartedAt))
			thought.Content = firstNonEmptyString(msg.ReasoningContent, msg.Content)
			thought.FinishedAt = firstChatTime(msg.ThoughtFinishedAt, msg.FinishedAt)
		}
		if !msg.IsThinking && strings.TrimSpace(msg.Content) != "" {
			answer := r.parts.get("answer", msg.ID, msg.StartedAt)
			answer.Content, answer.FinishedAt = msg.Content, msg.FinishedAt
		}
		for _, call := range msg.ToolCalls {
			tool := r.parts.get("tool", call.ID, firstChatTime(msg.FinishedAt, msg.ThoughtFinishedAt, msg.StartedAt))
			tool.ToolCallName, tool.ToolCallArgs = call.Name, call.Arguments
			tool.ToolCallStatus, tool.PlaceholderReason = model.ToolCallStatusPlaceholder, "unknown"
		}
	case model.MessageRoleTool:
		tool := r.parts.get("tool", firstNonEmptyString(msg.ToolCallID, msg.ID), msg.StartedAt)
		tool.StartedAt = firstChatTime(msg.StartedAt, tool.StartedAt)
		tool.Content, tool.FinishedAt = msg.Content, msg.FinishedAt
		tool.ToolCallStatus, tool.PlaceholderReason = model.ToolCallStatusSuccess, ""
		if msg.Placeholder {
			tool.ToolCallStatus, tool.PlaceholderReason = model.ToolCallStatusPlaceholder, msg.PlaceholderReason
		} else if msg.Failed {
			tool.ToolCallStatus = model.ToolCallStatusError
		}
	}
}

func (r *groupChatRound) mergeRun(run *groupChatRun) {
	if r.row.RoundUsage != nil {
		return
	}
	r.row.State = "streaming"
	r.startedAt = run.startedAt
	for _, live := range run.parts.ordered {
		saved := r.parts.byID[live.Kind+":"+live.ID]
		if saved != nil {
			// A flushed text segment has the same ID as its stream. A tool
			// can also be flushed as a placeholder before its result arrives.
			if saved.Kind != "tool" || saved.ToolCallStatus != model.ToolCallStatusPlaceholder {
				continue
			}
			activity := live.activity()
			saved.ToolCallStatus, saved.PlaceholderReason = activity.ToolCallStatus, activity.PlaceholderReason
			saved.Content, saved.FinishedAt = activity.Content, activity.FinishedAt
			continue
		}
		part := r.parts.get(live.Kind, live.ID, live.StartedAt)
		*part = *live
	}
}

func (r *groupChatRound) reply() (groupChatMessage, bool) {
	row := r.row
	var answer []string
	for _, part := range r.parts.ordered {
		activity := part.activity()
		if activity.StartedAt > 0 && (row.StartedAt == 0 || activity.StartedAt < row.StartedAt) {
			row.StartedAt = activity.StartedAt
		}
		row.FinishedAt = max(row.FinishedAt, activity.FinishedAt)
		if activity.Kind != "answer" {
			row.Activity = append(row.Activity, activity)
			continue
		}
		row.Replying = row.Replying || activity.InProgress
		if strings.TrimSpace(activity.Content) != "" {
			answer = append(answer, activity.Content)
			row.References = append(row.References, activity.ID)
		}
	}
	row.Content = strings.Join(answer, "\n\n")
	row.Timestamp = max(row.Timestamp, firstChatTime(row.StartedAt, r.startedAt))
	row.StartedAt = firstChatTime(r.startedAt, row.StartedAt)
	if usage := row.RoundUsage; usage != nil {
		row.StartedAt, row.FinishedAt = usage.StartedAt, usage.FinishedAt
	}
	if row.State == "streaming" {
		row.FinishedAt = 0
	}
	return row, len(answer) > 0 || len(row.Activity) > 0 || row.State == "streaming" || row.RoundUsage != nil
}

func firstChatTime(times ...int64) int64 {
	for _, timestamp := range times {
		if timestamp > 0 {
			return timestamp
		}
	}
	return 0
}

type groupChatRun struct {
	runID      string
	sessionID  string
	questionID string
	startedAt  int64
	parts      groupChatParts
}

// The event buffer normally begins at RunStarted. During a very long turn
// its retained suffix may start inside an activity, so accept that activity's
// session and let the processing queue item identify the user message.
func (r *groupChatRun) matches(event model.BaseEvent) bool {
	if r.runID == "" {
		r.runID, r.sessionID = event.RunID, event.SessionID
	}
	return r.runID == event.RunID && r.sessionID == event.SessionID
}

func (r *groupChatRun) text(event model.BaseEvent, id string, ended bool) *groupChatPart {
	kind := "answer"
	if event.External["isThinking"] == true || r.parts.byID["thought:"+id] != nil {
		kind = "thought"
	}
	part := r.parts.get(kind, id, event.Timestamp)
	part.InProgress = !ended
	if ended {
		part.FinishedAt = event.Timestamp
	}
	return part
}

func (r *groupChatRun) tool(event model.BaseEvent, id, name string) *groupChatPart {
	part := r.parts.get("tool", id, event.Timestamp)
	part.ToolCallName = firstNonEmptyString(name, part.ToolCallName)
	if part.ToolCallStatus == "" {
		part.ToolCallStatus = model.ToolCallStatusProcessing
	}
	return part
}

func (h *Handler) groupChatLiveRun(ctx context.Context, jobID string, start, tail uint64) *groupChatRun {
	if start >= tail {
		return nil
	}
	reader, err := h.jobService.Subscribe(jobID, start)
	if err != nil {
		return nil
	}
	defer reader.Close()
	var run groupChatRun
replay:
	for reader.Cursor() < tail {
		entries, status := reader.ReadWithTimeout(ctx, 100*time.Millisecond, 256)
		if status != job.ReadOK {
			break
		}
		for _, entry := range entries {
			if entry.Seq > tail {
				break replay
			}
			switch event := entry.Event.(type) {
			case *model.RunStartedEvent:
				run = groupChatRun{runID: event.RunID, sessionID: event.SessionID, questionID: event.ClientMessageID, startedAt: event.Timestamp}
			case *model.TextMessageStartEvent:
				if event.Role == model.MessageRoleAssistant && run.matches(event.BaseEvent) {
					run.text(event.BaseEvent, event.MessageID, false)
				}
			case *model.TextMessageContentEvent:
				if event.Role == model.MessageRoleAssistant && run.matches(event.BaseEvent) {
					part := run.text(event.BaseEvent, event.MessageID, false)
					part.deltas = append(part.deltas, event.Delta)
				}
			case *model.TextMessageEndEvent:
				if event.Role == model.MessageRoleAssistant && run.matches(event.BaseEvent) {
					if run.parts.byID["thought:"+event.MessageID] != nil || run.parts.byID["answer:"+event.MessageID] != nil {
						run.text(event.BaseEvent, event.MessageID, true)
					}
				}
			case *model.ToolCallStartEvent:
				if run.matches(event.BaseEvent) {
					run.tool(event.BaseEvent, event.ToolCallID, event.ToolCallName)
				}
			case *model.ToolCallArgsEvent:
				if run.matches(event.BaseEvent) {
					part := run.tool(event.BaseEvent, event.ToolCallID, event.ToolCallName)
					if event.Replace {
						part.args = part.args[:0]
					}
					part.args = append(part.args, event.Delta)
				}
			case *model.ToolCallResultEvent:
				if run.matches(event.BaseEvent) {
					part := run.tool(event.BaseEvent, event.ToolCallID, event.ToolCallName)
					part.deltas = append(part.deltas, event.Delta)
					if event.ToolCallStatus != "" {
						part.ToolCallStatus = event.ToolCallStatus
					}
				}
			case *model.ToolCallEndEvent:
				if run.matches(event.BaseEvent) {
					part := run.tool(event.BaseEvent, event.ToolCallID, event.ToolCallName)
					if event.ToolCallStatus != "" {
						part.ToolCallStatus = event.ToolCallStatus
					}
					part.PlaceholderReason, _ = event.External["placeholderReason"].(string)
					part.FinishedAt = event.Timestamp
				}
			case *model.ToolCallStitchedEvent:
				if part := run.parts.byID["tool:"+event.ToolCallID]; part != nil && run.matches(event.BaseEvent) {
					part.deltas = []string{event.Delta}
					part.ToolCallStatus, part.PlaceholderReason = event.ToolCallStatus, ""
					part.FinishedAt = event.Timestamp
				}
			case *model.RunFinishedEvent:
				if run.runID == event.RunID {
					run = groupChatRun{}
				}
			case *model.RunErrorEvent:
				if run.runID == event.RunID {
					run = groupChatRun{}
				}
			}
			if entry.Seq != 0 {
				reader.Ack(entry.Seq)
			}
		}
	}
	if run.sessionID == "" {
		return nil
	}
	return &run
}
