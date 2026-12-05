package handler

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fanlv/quartet/backend/pkg/messaging"
	"github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/types/agui"
	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/model"
)

type imIdempotencyRunner struct {
	calls atomic.Int32
}

func (*imIdempotencyRunner) InitSession(context.Context, string, *model.SessionOverrides) (string, error) {
	return "session-im", nil
}

func (r *imIdempotencyRunner) RunIteration(context.Context, string, []*chatmessage.Message, agui.EventHandler) error {
	r.calls.Add(1)
	return nil
}

func (*imIdempotencyRunner) SessionModelID(string) string { return "" }

func TestIMFirstMessageRedeliveryReusesJobAndRunsAIProviderOnce(t *testing.T) {
	t.Setenv("LOCAL_MEMORY", t.TempDir())
	ws := &model.Workspace{ID: "ws-im", Workdir: t.TempDir()}
	workspaces := &createJobWorkspaceService{workspace: ws}
	jobs, err := job.NewService(workspaces)
	if err != nil {
		t.Fatalf("job.NewService: %v", err)
	}
	gateway := &imGateway{h: &Handler{
		workspaceService:  workspaces,
		jobService:        jobs,
		settingsService:   &imTaskSettings{workspaceID: ws.ID},
		recentDirsService: createJobRecentDirsService{},
	}}
	msg := &messaging.Message{Platform: messaging.PlatformLark, ChatID: "chat-1", MessageID: "msg-1", Content: "hello"}
	mappingWithoutJob := &model.IMJobMapping{Platform: "lark", ChatID: "chat-1", WorkspaceID: ws.ID}
	config := &model.IMSessionAIProviderConfig{ModelID: "model-1"}

	first, _, err := gateway.resolveJob(context.Background(), msg, nil, config, "codex")
	if err != nil {
		t.Fatalf("first resolveJob: %v", err)
	}
	// Redelivery still has no saved JobID. Even with a workspace mapping,
	// it must recover the durable Job created on the first delivery.
	second, _, err := gateway.resolveJob(context.Background(), msg, mappingWithoutJob, config, "codex")
	if err != nil {
		t.Fatalf("redelivery resolveJob: %v", err)
	}
	if first.ID == "" || first.ID != second.ID {
		t.Fatalf("redelivery jobs=(%q,%q), want same non-empty ID", first.ID, second.ID)
	}
	if got, want := first.CreationClientMessageID, imCreateJobClientMessageID(msg); got != want {
		t.Fatalf("creation clientMessageId=%q, want %q", got, want)
	}
	listed, _, _, _ := jobs.ListByWorkspacePaged(ws.ID, "", 10, false)
	if len(listed) != 1 || listed[0].ID != first.ID {
		t.Fatalf("listed Jobs = %+v, want only %q", listed, first.ID)
	}

	opts := &job.SendMessageOptions{
		SessionID:       "session-im",
		ClientMessageID: imClientMessageID(msg),
		Messages:        []*chatmessage.Message{chatmessage.UserMessage(msg.Content)},
		AIProviderType:  "codex",
		ModelID:         config.ModelID,
	}
	runner := &imIdempotencyRunner{}
	firstSend, err := jobs.SendMessage(context.Background(), first.ID, runner, opts)
	if err != nil || !firstSend.Started() {
		t.Fatalf("first SendMessage=(%#v,%v), want started", firstSend, err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		receipt, found, lookupErr := jobs.LookupMessage(first.ID, opts)
		if lookupErr != nil {
			t.Fatalf("LookupMessage: %v", lookupErr)
		}
		if found && receipt.State == model.ClientMessageStateCompleted {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for completed receipt: found=%t receipt=%#v", found, receipt)
		}
		time.Sleep(time.Millisecond)
	}
	duplicate, err := jobs.SendMessage(context.Background(), second.ID, runner, opts)
	if err != nil || duplicate.Disposition != job.SendMessageDuplicate {
		t.Fatalf("redelivery SendMessage=(%#v,%v), want duplicate", duplicate, err)
	}
	if got := runner.calls.Load(); got != 1 {
		t.Fatalf("AI Provider executions=%d, want 1", got)
	}
}
