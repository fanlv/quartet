package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/pkg/fileserver"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

const (
	TasksID        = "tasks"
	UploadsID      = "uploads"
	PushMessagesID = "push-messages"
)

var (
	ErrInvalidHistoryFilter = errors.New("invalid history cleanup filter")
	ErrHistoryChanged       = errors.New("storage contents changed since the preview; preview the cleanup again")
)

type HistoryJobs interface {
	HistoryCleanupCandidates(workspaceID string, before time.Time) ([]*model.Job, int)
	MarkHistoryDeleted(preview *model.Job, before time.Time) (bool, error)
}

type HistoryPushMessages interface {
	HistoryMessageCandidates(context.Context, time.Time) ([]repository.PushMessageHistoryEntry, error)
	RemoveHistoryMessage(repository.PushMessageHistoryEntry, time.Time) (bool, error)
}

type historyPlan struct {
	preview model.StorageHistoryPreview
	before  time.Time
	memory  string
	jobs    []historyJob
	files   []historyFile
	pushes  []repository.PushMessageHistoryEntry
}

type historyJob struct {
	job  *model.Job
	dir  fs.FileInfo
	size int64
}

type historyFile struct {
	name string
	info fs.FileInfo
}

func (s *Service) PreviewHistory(ctx context.Context, filter model.StorageHistoryFilter, jobs HistoryJobs, messages HistoryPushMessages) (model.StorageHistoryPreview, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	plan, err := planHistory(ctx, filter, jobs, messages)
	return plan.preview, err
}

func (s *Service) CleanupHistory(
	ctx context.Context, request model.StorageHistoryCleanupRequest, jobs HistoryJobs, messages HistoryPushMessages,
	deleteMarkedJob func(context.Context, *model.Job) error,
) (model.StorageHistoryCleanupResult, error) {
	var result model.StorageHistoryCleanupResult
	if len(request.Snapshot) != sha256.Size*2 {
		return result, fmt.Errorf("%w: a cleanup preview is required", ErrInvalidHistoryFilter)
	}
	if !s.cleanupMu.TryLock() {
		return result, ErrCleanupBusy
	}
	defer s.cleanupMu.Unlock()

	scanCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	plan, err := planHistory(scanCtx, request.StorageHistoryFilter, jobs, messages)
	cancel()
	if err != nil {
		return result, err
	}
	if request.Snapshot != plan.preview.Snapshot {
		return result, ErrHistoryChanged
	}
	result.SkippedCount = plan.preview.SkippedCount

	switch request.Target {
	case TasksID:
		err = plan.removeJobs(ctx, jobs, deleteMarkedJob, &result)
	case UploadsID:
		err = plan.removeAttachments(ctx, &result)
	case PushMessagesID:
		err = plan.removePushMessages(ctx, messages, &result)
	}
	if err != nil {
		result.Error = err.Error()
	}
	return result, nil
}

func planHistory(ctx context.Context, filter model.StorageHistoryFilter, jobs HistoryJobs, messages HistoryPushMessages) (historyPlan, error) {
	var plan historyPlan
	if (filter.Target != TasksID && filter.Target != UploadsID && filter.Target != PushMessagesID) ||
		(filter.WorkspaceID != "" && (filter.Target != TasksID || !storageID(filter.WorkspaceID))) {
		return plan, fmt.Errorf("%w: %s workspace %q", ErrInvalidHistoryFilter, filter.Target, filter.WorkspaceID)
	}
	before, err := time.Parse(time.DateOnly, filter.BeforeDate)
	if err != nil {
		return plan, fmt.Errorf("%w: beforeDate: %w", ErrInvalidHistoryFilter, err)
	}
	if before.Format(time.DateOnly) != filter.BeforeDate || before.Year() < 1 {
		return plan, fmt.Errorf("%w: beforeDate must be YYYY-MM-DD, got %q", ErrInvalidHistoryFilter, filter.BeforeDate)
	}
	memory, err := typepath.LocalMemoryDir()
	if err != nil {
		return plan, err
	}
	plan.memory, plan.before = memory, before

	switch filter.Target {
	case TasksID:
		err = plan.scanJobs(ctx, filter.WorkspaceID, jobs)
	case UploadsID:
		err = plan.scanAttachments(ctx)
	case PushMessagesID:
		plan.pushes, err = messages.HistoryMessageCandidates(ctx, before)
	}
	if err != nil {
		return plan, err
	}

	// Bind the destructive request to the exact previewed candidates and
	// cutoff. Reordering or retrying a request cannot add new deletions.
	hash := sha256.New()
	fmt.Fprintf(hash, "%q %q %s %d\n", filter.Target, filter.WorkspaceID, before.Format(time.RFC3339), plan.preview.SkippedCount)
	for _, entry := range plan.jobs {
		j := entry.job
		fmt.Fprintf(hash, "%q %q %s %s %t %d\n", j.WorkspaceID, j.ID, j.CreatedAt.UTC().Format(time.RFC3339Nano),
			j.UpdatedAt.UTC().Format(time.RFC3339Nano), j.Deleted, entry.size)
		plan.preview.Bytes += entry.size
	}
	for _, file := range plan.files {
		fmt.Fprintf(hash, "%q %d %d\n", file.name, file.info.ModTime().UnixNano(), file.info.Size())
		plan.preview.Bytes += file.info.Size()
	}
	for _, entry := range plan.pushes {
		fmt.Fprintf(hash, "%q %q %d %q %d %d %d\n", entry.UserID, entry.ID, entry.CreatedAt, entry.Fingerprint,
			entry.Bytes, entry.MetadataAt, entry.ContentAt)
		plan.preview.Bytes += entry.Bytes
	}
	plan.preview.Count = len(plan.jobs) + len(plan.files) + len(plan.pushes)
	plan.preview.Snapshot = hex.EncodeToString(hash.Sum(nil))
	return plan, nil
}

func (p *historyPlan) removePushMessages(ctx context.Context, messages HistoryPushMessages, result *model.StorageHistoryCleanupResult) error {
	var failures []error
	for _, message := range p.pushes {
		if err := ctx.Err(); err != nil {
			return errors.Join(append(failures, err)...)
		}
		removed, err := messages.RemoveHistoryMessage(message, p.before)
		switch {
		case err != nil:
			failures = append(failures, fmt.Errorf("push message %s: %w", message.ID, err))
		case !removed:
			result.SkippedCount++
		default:
			result.RemovedCount++
			result.RemovedBytes += message.Bytes
		}
	}
	return errors.Join(failures...)
}

func storageID(id string) bool {
	return filepath.IsLocal(id) && id != "." && !strings.ContainsAny(id, "/\\\x00")
}

func (p *historyPlan) scanJobs(ctx context.Context, workspaceID string, jobs HistoryJobs) error {
	candidates, skipped := jobs.HistoryCleanupCandidates(workspaceID, p.before)
	p.preview.SkippedCount = skipped
	slices.SortFunc(candidates, func(a, b *model.Job) int { return strings.Compare(a.ID, b.ID) })
	for _, job := range candidates {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !storageID(job.ID) {
			return fmt.Errorf("invalid job storage ID %q", job.ID)
		}
		if !storageID(job.WorkspaceID) {
			return fmt.Errorf("invalid workspace storage ID %q for job %q", job.WorkspaceID, job.ID)
		}
		entry := historyJob{job: job}
		dir := typepath.LocalJobDirInWorkspace(job.WorkspaceID, job.ID)
		root, err := openStorageRoot(p.memory, dir)
		if errors.Is(err, fs.ErrNotExist) {
			p.jobs = append(p.jobs, entry)
			continue
		}
		if err != nil {
			return err
		}
		entry.dir, err = root.Stat(".")
		if err == nil {
			err = walkFiles(ctx, root, nil, func(_ string, info fs.FileInfo) { entry.size += info.Size() })
		}
		root.Close()
		if err != nil {
			return err
		}
		p.jobs = append(p.jobs, entry)
	}
	return nil
}

func (p *historyPlan) scanAttachments(ctx context.Context) error {
	root, err := uploadsRoot(p.memory)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	return walkFiles(ctx, root, nil, func(name string, info fs.FileInfo) {
		if model.BeforeStorageDate(info.ModTime(), p.before) && !strings.HasPrefix(filepath.Base(name), fileserver.UploadTempPrefix) {
			p.files = append(p.files, historyFile{name, info})
		}
	})
}

func uploadsRoot(memory string) (*os.Root, error) {
	uploads, err := typepath.UploadsDir()
	if err != nil {
		return nil, err
	}
	return openStorageRoot(memory, uploads)
}

func (p *historyPlan) removeJobs(ctx context.Context, jobs HistoryJobs, deleteMarkedJob func(context.Context, *model.Job) error, result *model.StorageHistoryCleanupResult) error {
	var failures []error
	for _, entry := range p.jobs {
		if err := ctx.Err(); err != nil {
			return errors.Join(append(failures, err)...)
		}
		marked, err := p.markJob(jobs, entry)
		if marked && err == nil {
			err = deleteMarkedJob(ctx, entry.job)
		}
		switch {
		case err != nil:
			failures = append(failures, fmt.Errorf("job %s: %w", entry.job.ID, err))
		case !marked:
			result.SkippedCount++
		default:
			result.RemovedCount++
			result.RemovedBytes += entry.size
		}
	}
	return errors.Join(failures...)
}

func (p *historyPlan) markJob(jobs HistoryJobs, entry historyJob) (bool, error) {
	job := entry.job
	dir := typepath.LocalJobDirInWorkspace(job.WorkspaceID, job.ID)
	root, err := openStorageRoot(p.memory, dir)
	if errors.Is(err, fs.ErrNotExist) {
		if entry.dir != nil {
			return false, nil
		}
	} else {
		if err != nil {
			return false, err
		}
		defer root.Close()
		current, err := root.Stat(".")
		if err != nil {
			return false, err
		}
		if entry.dir == nil || !os.SameFile(entry.dir, current) {
			return false, nil
		}
	}
	return jobs.MarkHistoryDeleted(job, p.before)
}

func (p *historyPlan) removeAttachments(ctx context.Context, result *model.StorageHistoryCleanupResult) error {
	if len(p.files) == 0 {
		return nil
	}
	root, err := uploadsRoot(p.memory)
	if errors.Is(err, fs.ErrNotExist) {
		result.SkippedCount += len(p.files)
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()

	var failures []error
	for _, file := range p.files {
		if err := ctx.Err(); err != nil {
			return errors.Join(append(failures, err)...)
		}
		removed := false
		err := fileserver.WithUploadCommitLock(func() error {
			current, err := root.Lstat(file.name)
			if err != nil {
				return err
			}
			if !current.Mode().IsRegular() || !os.SameFile(file.info, current) ||
				!current.ModTime().Equal(file.info.ModTime()) || current.Size() != file.info.Size() {
				return nil
			}
			if err := root.Remove(file.name); err != nil {
				return err
			}
			removed = true
			return nil
		})
		switch {
		case err != nil && !errors.Is(err, fs.ErrNotExist):
			failures = append(failures, err)
		case !removed:
			result.SkippedCount++
		default:
			result.RemovedCount++
			result.RemovedBytes += file.info.Size()
		}
	}
	return errors.Join(failures...)
}
