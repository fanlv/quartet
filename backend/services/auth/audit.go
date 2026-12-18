package auth

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/fanlv/sophia/backend/pkg/logger"
	"github.com/fanlv/sophia/backend/types/model"
)

const (
	AuditInitialize           = "initialize"
	AuditLogin                = "login"
	AuditSessionSeen          = "session_seen"
	AuditAuthenticatedRequest = "authenticated_request"

	auditSampleWindow = 5 * time.Minute
	maxAuditSamples   = 4096
)

type auditSource struct {
	action    string
	sessionID string
	ip        string
	https     bool
	status    int
}

type auditSamples struct {
	mu     sync.Mutex
	window time.Time
	seen   map[auditSource]struct{}
}

// RecordAudit stores login outcomes and authenticated activity independently of
// the application log level. The audit ID links requests without exposing the session lookup key.
func (s *Service) RecordAudit(ctx context.Context, event model.AuthAuditEvent, principal *model.AuthPrincipal) {
	event.At = time.Now().UTC()
	if principal != nil {
		event.UserID = principal.User.ID
		if principal.SessionHash != "" {
			event.SessionID = tokenHash("auth-audit:" + principal.SessionHash)[:32]
		}
	}

	// Coalesce repeated observations and rejected traffic that never reached a password check.
	switch {
	case event.Action == AuditSessionSeen,
		event.Action == AuditLogin && (event.Status == http.StatusTooManyRequests || event.Status == http.StatusBadRequest),
		event.Action == AuditInitialize && event.Status >= http.StatusBadRequest:
		s.recordSample(ctx, event)
		return
	}

	s.appendAudit(ctx, event)
	if event.Action == AuditLogin || event.Action == AuditInitialize {
		logger.Infof(ctx, "[auth.audit] action=%s status=%d userId=%s sourceIP=%s https=%t",
			event.Action, event.Status, event.UserID, event.SourceIP, event.HTTPS)
	}
}

func (s *Service) recordSample(ctx context.Context, event model.AuthAuditEvent) {
	samples := &s.auditSamples
	samples.mu.Lock()
	defer samples.mu.Unlock()
	window := time.Now().UTC().Truncate(auditSampleWindow)
	if samples.seen == nil || !window.Equal(samples.window) {
		samples.window = window
		samples.seen = make(map[auditSource]struct{})
	}
	key := auditSource{
		action: event.Action, sessionID: event.SessionID, ip: event.SourceIP,
		https: event.HTTPS, status: event.Status,
	}
	if _, ok := samples.seen[key]; ok {
		return
	}
	if s.appendAudit(ctx, event) && len(samples.seen) < maxAuditSamples {
		samples.seen[key] = struct{}{}
	}
}

func (s *Service) appendAudit(ctx context.Context, event model.AuthAuditEvent) bool {
	if err := s.repo.AppendAudit(event); err != nil {
		logger.Errorf(ctx, "[auth.audit] write failed: %v", err)
		return false
	}
	return true
}
