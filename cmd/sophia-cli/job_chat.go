package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/fanlv/sophia/backend/types/model"
	"github.com/google/uuid"
)

type jobSubmission struct {
	JobID           string                   `json:"jobId"`
	ClientMessageID string                   `json:"clientMessageId"`
	Status          string                   `json:"status"`
	State           model.ClientMessageState `json:"messageState"`
}

func cmdJobStart(args []string) error {
	fs := flag.NewFlagSet("start", flag.ContinueOnError)
	agentID := fs.String("agent", "", "Agent ID for the new Job")
	workdir := fs.String("workdir", "", "working directory within the Agent (defaults to the Agent directory)")
	var message model.JobMessageRequest
	prompt := addJobMessageFlags(fs, &message)
	fs.Usage = usageFor("job", fs, "start --agent <agentId> --ai-provider <id> --text <text|-> [flags]",
		"Create an interactive Job and submit its first message.")
	if err := parseFlagsNoArgs(fs, args); err != nil {
		return err
	}
	if strings.TrimSpace(*agentID) == "" || strings.TrimSpace(message.AIProviderType) == "" {
		return fmt.Errorf("--agent and --ai-provider are required")
	}
	if err := prepareJobMessage(&message, *prompt); err != nil {
		return err
	}

	ctx := context.Background()
	c := newClient()
	created, err := c.createJob(ctx, &model.CreateJobRequest{
		AgentID: strings.TrimSpace(*agentID), Workdir: *workdir,
		AIProviderType: message.AIProviderType, ModelID: message.ModelID,
		ClientMessageID: message.ClientMessageID,
	})
	if err != nil {
		return fmt.Errorf("create Job with --request-id %s: %w", message.ClientMessageID, err)
	}
	if created.JobID == "" {
		return fmt.Errorf("create Job with --request-id %s: response is missing jobId", message.ClientMessageID)
	}
	return submitJobMessage(ctx, c, created.JobID, &message)
}

func cmdJobSend(args []string) error {
	fs := flag.NewFlagSet("send", flag.ContinueOnError)
	var message model.JobMessageRequest
	prompt := addJobMessageFlags(fs, &message)
	fs.StringVar(&message.SessionID, "session", "", "target Session ID (defaults to the latest Session)")
	fs.Usage = usageFor("job", fs, "send <jobId> --text <text|-> [flags]",
		"Submit a message to an existing Job.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}
	if err := prepareJobMessage(&message, *prompt); err != nil {
		return err
	}
	return submitJobMessage(context.Background(), newClient(), id, &message)
}

func addJobMessageFlags(fs *flag.FlagSet, req *model.JobMessageRequest) *string {
	fs.StringVar(&req.AIProviderType, "ai-provider", "", "AI Provider ID for this message")
	fs.StringVar(&req.ModelID, "model", "", "model ID for this message")
	fs.StringVar(&req.ClientMessageID, "request-id", "", "stable message ID to reuse when retrying the same submission")
	return fs.String("text", "", "message text, or - to read from stdin")
}

func prepareJobMessage(req *model.JobMessageRequest, prompt string) error {
	if prompt == "-" {
		raw, err := io.ReadAll(os.Stdin)
		if err != nil {
			return fmt.Errorf("read message from stdin: %w", err)
		}
		prompt = string(raw)
	}
	if strings.TrimSpace(prompt) == "" {
		return fmt.Errorf("--text must provide a non-empty message")
	}
	req.ClientMessageID = strings.TrimSpace(req.ClientMessageID)
	if req.ClientMessageID == "" {
		req.ClientMessageID = uuid.NewString()
	}
	req.AIProviderType = strings.TrimSpace(req.AIProviderType)
	req.ModelID = strings.TrimSpace(req.ModelID)
	req.BypassCommand = true
	req.Messages = []model.RequestMessage{{
		ID: req.ClientMessageID, Type: "text", Role: "user", Content: prompt, Timestamp: time.Now().UnixMilli(),
	}}
	return nil
}

func submitJobMessage(ctx context.Context, c *client, jobID string, req *model.JobMessageRequest) error {
	submission, err := c.sendJobMessage(ctx, jobID, req)
	if err != nil {
		return fmt.Errorf("send to Job %s with --request-id %s: %w", jobID, req.ClientMessageID, err)
	}
	if submission.ClientMessageID != req.ClientMessageID || submission.State == "" {
		return fmt.Errorf("send to Job %s with --request-id %s: response did not contain the matching message receipt", jobID, req.ClientMessageID)
	}
	if submission.State == model.ClientMessageStateDeleted {
		return fmt.Errorf("message %s was removed from Job %s's queue", req.ClientMessageID, jobID)
	}
	submission.JobID = jobID
	return printJSON(submission)
}

func cmdJobWait(args []string) error {
	fs := flag.NewFlagSet("wait", flag.ContinueOnError)
	messageID := fs.String("message-id", "", "clientMessageId returned by start or send")
	timeout := fs.Duration("timeout", 30*time.Minute, "maximum time to wait for this message")
	fs.Usage = usageFor("job", fs, "wait <jobId> --message-id <id> [--timeout <duration>]",
		"Wait for a specific message and print its final receipt as JSON.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}
	if strings.TrimSpace(*messageID) == "" || *timeout <= 0 {
		return fmt.Errorf("pass --message-id and use a positive timeout")
	}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	receipt, err := waitForJobMessage(ctx, newClient(), id, strings.TrimSpace(*messageID))
	if err != nil {
		return fmt.Errorf("wait for message %s in Job %s: %w", *messageID, id, err)
	}
	if err := printJSON(struct {
		JobID string `json:"jobId"`
		*model.JobMessageReceipt
	}{id, receipt}); err != nil {
		return err
	}
	if receipt.State == model.ClientMessageStateCompleted {
		return nil
	}
	outcome := string(receipt.State)
	if receipt.Error != "" {
		outcome += ": " + receipt.Error
	}
	return fmt.Errorf("message %s in Job %s ended with %s", receipt.ClientMessageID, id, outcome)
}

func waitForJobMessage(ctx context.Context, c *client, jobID, messageID string) (*model.JobMessageReceipt, error) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		receipt, err := c.jobMessageReceipt(ctx, jobID, messageID)
		if err != nil {
			return nil, err
		}
		if receipt.ClientMessageID != messageID {
			return nil, fmt.Errorf("unexpected receipt ID %q", receipt.ClientMessageID)
		}
		switch receipt.State {
		case model.ClientMessageStateCompleted, model.ClientMessageStateFailed, model.ClientMessageStateStopped,
			model.ClientMessageStateInterrupted, model.ClientMessageStateBlocked, model.ClientMessageStateDeleted:
			return receipt, nil
		case model.ClientMessageStateQueued, model.ClientMessageStateProcessing:
			select {
			case <-ticker.C:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		default:
			return nil, fmt.Errorf("unexpected message state %q", receipt.State)
		}
	}
}

func cmdJobHistory(args []string) error {
	fs := flag.NewFlagSet("history", flag.ContinueOnError)
	sessionID := fs.String("session", "", "Session ID (defaults to the latest conversation Session)")
	before := fs.String("before", "", "history cursor from the previous page")
	limit := fs.Int("limit", 80, "maximum number of history entries")
	fs.Usage = usageFor("job", fs, "history <jobId> [--session <id>] [--before <cursor>] [--limit N]",
		"Print a page of messages from a Session belonging to the Job.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}
	ctx := context.Background()
	c := newClient()
	raw, err := c.getJob(ctx, id)
	if err != nil {
		return err
	}
	snapshot, err := decode[model.Job](raw)
	if err != nil {
		return err
	}
	sid := strings.TrimSpace(*sessionID)
	if sid == "" {
		if len(snapshot.SessionIDs) == 0 {
			if len(snapshot.GraphSessionIDs) > 0 {
				return fmt.Errorf("specify a Graph node Session from Job %s with --session <id>", id)
			}
			return fmt.Errorf("Job %s has no Session yet", id)
		}
		sid = snapshot.SessionIDs[len(snapshot.SessionIDs)-1]
	} else if !slices.Contains(snapshot.SessionIDs, sid) && !slices.Contains(snapshot.GraphSessionIDs, sid) {
		return fmt.Errorf("Session %s does not belong to Job %s", sid, id)
	}
	page, err := c.jobSessionHistory(ctx, sid, *before, *limit)
	if err != nil {
		return err
	}
	return printJSON(struct {
		JobID     string `json:"jobId"`
		SessionID string `json:"sessionId"`
		*model.GetMessagesResponse
	}{id, sid, page})
}
