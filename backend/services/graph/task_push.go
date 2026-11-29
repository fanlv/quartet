package graph

import (
	"context"

	"github.com/fanlv/quartet/backend/types/model"
)

type runActorKey struct{}

// WithRunActor carries the authenticated initiator until a Graph execution is
// committed. Callers without a Quartet account (such as timers) omit it.
func WithRunActor(ctx context.Context, userID string) context.Context {
	return context.WithValue(ctx, runActorKey{}, userID)
}

func (s *serviceImpl) SetTaskPushSink(sink func(model.TaskPushEvent)) {
	s.taskPushSink = sink
}

func (s *serviceImpl) startTaskPush(ctx context.Context, run *model.GraphRun) {
	actorID, _ := ctx.Value(runActorKey{}).(string)
	run.ActiveTaskPush = nil
	if s.taskPushSink != nil {
		run.ActiveTaskPush = model.NewTaskPushEvent(actorID, run.JobID, "", run.ID)
	}
}

func (s *serviceImpl) saveRunResult(ctx context.Context, run *model.GraphRun) error {
	active := run.ActiveTaskPush
	if active == nil {
		return s.runRepo.SaveRun(ctx, run)
	}
	switch run.Status {
	case model.GraphRunStatusCompleted, model.GraphRunStatusFailed, model.GraphRunStatusStopped, model.GraphRunStatusTimedOut:
	default:
		return s.runRepo.SaveRun(ctx, run)
	}
	previous := run.TaskPushResults
	run.TaskPushResults = active.Complete(string(run.Status), run.FinishedAt, previous)
	run.ActiveTaskPush = nil
	if err := s.runRepo.SaveRun(ctx, run); err != nil {
		run.ActiveTaskPush, run.TaskPushResults = active, previous
		return err
	}
	if s.taskPushSink != nil {
		s.taskPushSink(run.TaskPushResults[len(run.TaskPushResults)-1])
	}
	return nil
}
