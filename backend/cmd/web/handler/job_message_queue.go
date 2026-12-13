package handler

import (
	"context"
	"fmt"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/msgextra"
)

func (h *Handler) JobMessageQueue(_ context.Context, c *app.RequestContext) {
	queueService, ok := h.jobService.(job.MessageQueueService)
	if !ok {
		httputil.InternalError(c, "message queue service is unavailable")
		return
	}
	snapshot, err := queueService.MessageQueue(c.Param("jobId"))
	if err != nil {
		httputil.MapError(c, err, jobErrMappings)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{"code": 0, "queue": snapshot})
}

func (h *Handler) JobMessageQueueDelete(ctx context.Context, c *app.RequestContext) {
	queueService, ok := h.jobService.(job.MessageQueueService)
	if !ok {
		httputil.InternalError(c, "message queue service is unavailable")
		return
	}
	snapshot, err := queueService.DeleteQueuedMessage(ctx, c.Param("jobId"), c.Param("messageId"))
	if err != nil {
		httputil.MapError(c, err, jobErrMappings)
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "queue": snapshot})
}

func (h *Handler) JobMessageQueueContinue(ctx context.Context, c *app.RequestContext) {
	queueService, ok := h.jobService.(job.MessageQueueService)
	if !ok {
		httputil.InternalError(c, "message queue service is unavailable")
		return
	}
	snapshot, err := queueService.ContinueMessageQueue(ctx, c.Param("jobId"))
	if err != nil {
		httputil.MapError(c, err, jobErrMappings)
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "queue": snapshot})
}

func (h *Handler) prepareQueuedJobDispatch(ctx context.Context, jobID string, item model.QueuedJobMessage) (job.JobRunner, *job.SendMessageOptions, error) {
	j, ok := h.jobService.Get(jobID)
	if !ok {
		return nil, nil, job.ErrJobNotFound
	}
	req := model.JobMessageRequest{
		Messages: item.Messages, ModelID: item.ModelID, AIProviderType: item.AIProviderType,
		SessionID: item.SessionID, ClientMessageID: item.ID, ACPMode: item.ACPMode,
		ACPThoughtLevel: item.ACPThoughtLevel, BypassCommand: item.BypassCommand,
	}
	opts, err := h.prepareJobMessage(j, &req)
	if err != nil {
		return nil, nil, err
	}
	opts.FromMessageQueue = true
	if j.GroupChat && item.CreatedAt > 0 {
		for _, message := range opts.Messages {
			message.Extra[msgextra.KeyStartedAt] = item.CreatedAt
		}
	}

	runner := newJobRunner(h, j)
	if item.AIProviderID != "" && item.AIProviderRevision != "" {
		binding, found, resolveErr := h.aiProviderCatalog.ResolveBinding(ctx, item.AIProviderID, item.AIProviderRevision)
		if resolveErr != nil {
			return nil, nil, resolveErr
		}
		if !found {
			return nil, nil, job.ErrJobNotRunnable
		}
		if err := h.validateInteractiveExecutionAIProvider(ctx, binding.AIProviderID, binding.Revision); err != nil {
			return nil, nil, err
		}
		if opts.SessionID != "" {
			session, exists := h.lookupSession(opts.SessionID)
			if !exists {
				return nil, nil, fmt.Errorf("session %s was not found", opts.SessionID)
			}
			sessionAIProviderID, sessionRevision := session.AIProviderID, session.AIProviderRevision
			if sessionAIProviderID == "" || sessionRevision == "" {
				legacy, legacyFound, legacyErr := h.aiProviderCatalog.ResolveLegacyBinding(ctx, session.Type)
				if legacyErr != nil {
					return nil, nil, legacyErr
				}
				if legacyFound {
					sessionAIProviderID, sessionRevision = legacy.AIProviderID, legacy.Revision
				}
			}
			if sessionAIProviderID != binding.AIProviderID || sessionRevision != binding.Revision {
				if item.SessionID != "" {
					return nil, nil, fmt.Errorf("session %s does not match queued AIProviderID %s revision %s", opts.SessionID, binding.AIProviderID, binding.Revision)
				}
				// The client selected an AI Provider revision but did not pin a session.
				// A later queue item may have advanced the Job's latest session, so
				// create a new session bound to the originally accepted revision.
				opts.SessionID = ""
			}
		}
		releaseExecution, acquired := h.aiProviderExecutions.acquireExecution(binding.AIProviderID)
		if !acquired {
			return nil, nil, job.ErrJobNotRunnable
		}
		runner.holdPreparedExecution(releaseExecution)
		opts.AIProviderBinding = &binding
	}
	runner.prepareAccepted = func(acceptedCtx context.Context, acceptedJobID string) error {
		if opts.SessionID != "" {
			h.maybeUpdateSessionModel(opts.SessionID, req.ModelID)
			h.maybeUpdateSessionACPFields(opts.SessionID, req.ACPMode, req.ACPThoughtLevel)
		}
		h.updateAcceptedJobTitle(acceptedCtx, acceptedJobID, j.Title, req.Messages)
		return nil
	}
	return runner, opts, nil
}
