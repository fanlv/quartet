package job

import (
	"context"
	"runtime/debug"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/model"
)

// recoverRunPanic must be registered directly with defer so recover can observe
// the panic. It finalizes the turn before the end hook runs.
func (s *serviceImpl) recoverRunPanic(ctx context.Context, job *model.Job, source string, terminal *terminalSnapshot) {
	if r := recover(); r != nil {
		panicErr := newRunPanicError(r)
		logger.Errorf(ctx, "[%s] panic: jobId=%s err=%v\n%s", source, job.ID, r, string(debug.Stack()))
		s.closePanicRoundIfOpen(job, panicErr)
		*terminal = s.failJob(ctx, job, panicErr.Error())
	}
}
