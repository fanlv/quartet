package terminal

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

const (
	ticketLifetime      = 20 * time.Second
	maxTerminals        = 24
	maxTerminalsPerUser = 4
)

type ticket struct {
	userID  string
	session [32]byte
	workdir string
	size    model.TerminalSize
	expires time.Time
}

// Service limits pending and connected terminals. A ticket is single-use and
// scoped to the login that requested it. Preparing one does not start a shell.
type Service struct {
	mu      sync.Mutex
	tickets map[string]ticket
}

func (s *Service) Prepare(userID string, session [32]byte, workdir string, size model.TerminalSize) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now()
	userCount := 0
	for id, t := range s.tickets {
		if !t.expires.IsZero() && !now.Before(t.expires) {
			delete(s.tickets, id)
		} else if t.userID == userID {
			userCount++
		}
	}
	if len(s.tickets) >= maxTerminals {
		return "", fmt.Errorf("server terminal limit reached (%d)", maxTerminals)
	}
	if userCount >= maxTerminalsPerUser {
		return "", fmt.Errorf("account terminal limit reached (%d)", maxTerminalsPerUser)
	}
	if s.tickets == nil {
		s.tickets = make(map[string]ticket)
	}
	id := uuid.NewString()
	s.tickets[id] = ticket{userID: userID, session: session, workdir: workdir, size: size, expires: now.Add(ticketLifetime)}
	return id, nil
}

func (s *Service) claim(id string, session [32]byte) (ticket, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tickets[id]
	if !ok || t.session != session || !time.Now().Before(t.expires) {
		return ticket{}, errors.New("terminal ticket is invalid, expired or already in use")
	}
	t.expires = time.Time{}
	s.tickets[id] = t
	return t, nil
}

func (s *Service) release(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.tickets, id)
}

func (s *Service) Serve(ctx context.Context, conn *websocket.Conn, id string, session [32]byte, authorize func() error) {
	defer conn.Close()
	t, err := s.claim(id, session)
	if err != nil {
		sendError(conn, err)
		return
	}
	defer s.release(id)

	if err := ctx.Err(); err != nil {
		sendError(conn, err)
		return
	}
	if err := authorize(); err != nil {
		sendError(conn, err)
		return
	}
	p, err := startProcess(t.workdir, t.size)
	if err != nil {
		logger.Warnf(ctx, "[terminal] start user=%s workdir=%q: %v", t.userID, t.workdir, err)
		sendError(conn, err)
		return
	}
	logger.Infof(ctx, "[terminal] opened user=%s workdir=%q shell=%q", t.userID, t.workdir, p.shell)
	defer logger.Infof(ctx, "[terminal] closed user=%s workdir=%q", t.userID, t.workdir)
	if err := relay(ctx, conn, p, t.workdir, authorize); err != nil {
		logger.Debugf(ctx, "[terminal] session ended user=%s: %v", t.userID, err)
	}
}
