package job

import (
	"errors"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
)

func (s *serviceImpl) HistoryCleanupCandidates(wsID string, before time.Time) ([]*model.Job, int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var jobs []*model.Job
	skipped := 0
	for _, job := range s.jobs {
		if job.WorkspaceID == "" || (wsID != "" && job.WorkspaceID != wsID) || !historyBefore(job, before) {
			continue
		}
		if s.historyBusyLocked(job) {
			skipped++
			continue
		}
		jobs = append(jobs, job.DeepCopy())
	}
	return jobs, skipped
}

func (s *serviceImpl) MarkHistoryDeleted(preview *model.Job, before time.Time) (bool, error) {
	marked, err := s.markDeleted(preview.ID, func(current *model.Job) bool {
		return current.WorkspaceID == preview.WorkspaceID &&
			current.CreatedAt.Equal(preview.CreatedAt) &&
			current.UpdatedAt.Equal(preview.UpdatedAt) &&
			historyBefore(current, before) && !s.historyBusyLocked(current)
	})
	if errors.Is(err, ErrJobNotFound) {
		return false, nil
	}
	return marked, err
}

func historyBefore(job *model.Job, before time.Time) bool {
	updated := job.UpdatedAt
	if updated.IsZero() {
		updated = job.CreatedAt
	}
	return !updated.IsZero() && model.BeforeStorageDate(updated, before)
}

// Caller holds s.mu. A tombstone is already fenced against new work.
func (s *serviceImpl) historyBusyLocked(job *model.Job) bool {
	if job.Deleted {
		return false
	}
	if job.Status == model.JobStatusRunning || len(job.MessageQueue) > 0 {
		return true
	}
	if job.Mode == model.JobModeGraph {
		if job.Status == model.JobStatusPending {
			return true
		}
		switch job.GraphStatus {
		case model.GraphRunStatusPending, model.GraphRunStatusRunning, model.GraphRunStatusRecovering,
			model.GraphRunStatusStepStopping, model.GraphRunStatusSessionStopping:
			return true
		}
	}
	s.doneMu.Lock()
	_, running := s.dones[job.ID]
	s.doneMu.Unlock()
	return running
}
