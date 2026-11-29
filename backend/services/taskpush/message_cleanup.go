package taskpush

import (
	"context"
	"errors"
	"time"

	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
)

func (s *Service) HistoryMessageCandidates(ctx context.Context, before time.Time) ([]repository.PushMessageHistoryEntry, error) {
	if err := s.messageArchiveError(); err != nil {
		return nil, err
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	return s.messages.HistoryCandidates(ctx, before)
}

func (s *Service) RemoveHistoryMessage(entry repository.PushMessageHistoryEntry, before time.Time) (bool, error) {
	if err := s.messageArchiveError(); err != nil {
		return false, err
	}
	s.messagesMu.Lock()
	defer s.messagesMu.Unlock()
	removed, err := s.messages.RemoveHistoryMessage(entry, before)
	if !removed || s.repo == nil {
		return removed, err
	}
	queueErr := s.repo.Update(func(state *model.PushState) bool {
		dispatch, exists := state.Dispatches[entry.ID]
		if !exists || dispatch.Event.MessageID != entry.ID || dispatch.Event.UserID != entry.UserID {
			return false
		}
		delete(state.Dispatches, entry.ID)
		return true
	})
	return true, errors.Join(err, queueErr)
}
