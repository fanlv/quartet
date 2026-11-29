package repository

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
)

const removedMessagePrefix = ".removed-"

type PushMessageHistoryEntry struct {
	ID          string
	UserID      string
	CreatedAt   int64
	Fingerprint string
	Bytes       int64
	MetadataAt  int64
	ContentAt   int64
}

func (r *PushMessageRepo) HistoryCandidates(ctx context.Context, before time.Time) ([]PushMessageHistoryEntry, error) {
	records, err := r.Recent(ctx, time.Time{})
	if err != nil {
		return nil, err
	}
	var entries []PushMessageHistoryEntry
	for _, record := range records {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !model.BeforeStorageDate(time.UnixMilli(record.CreatedAt), before) {
			continue
		}
		account, err := os.OpenRoot(r.accountDir(record.UserID))
		if err != nil {
			return nil, err
		}
		entry, err := pushMessageHistoryEntry(account, record)
		account.Close()
		if err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

func pushMessageHistoryEntry(account *os.Root, record PushMessageRecord) (PushMessageHistoryEntry, error) {
	dir, err := account.Lstat(record.ID)
	if err != nil {
		return PushMessageHistoryEntry{}, err
	}
	if !dir.IsDir() {
		return PushMessageHistoryEntry{}, fmt.Errorf("push message %s must be an archive directory", record.ID)
	}
	metadata, err := account.Lstat(filepath.Join(record.ID, "message.json"))
	if err != nil {
		return PushMessageHistoryEntry{}, err
	}
	content, err := account.Lstat(filepath.Join(record.ID, "content.md"))
	if err != nil {
		return PushMessageHistoryEntry{}, err
	}
	if !metadata.Mode().IsRegular() || !content.Mode().IsRegular() {
		return PushMessageHistoryEntry{}, fmt.Errorf("push message %s must contain regular archive files", record.ID)
	}
	return PushMessageHistoryEntry{
		ID: record.ID, UserID: record.UserID, CreatedAt: record.CreatedAt, Fingerprint: record.Fingerprint,
		Bytes: metadata.Size() + content.Size(), MetadataAt: metadata.ModTime().UnixNano(), ContentAt: content.ModTime().UnixNano(),
	}, nil
}

func (r *PushMessageRepo) RemoveHistoryMessage(entry PushMessageHistoryEntry, before time.Time) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	record, err := r.Record(entry.UserID, entry.ID)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if record.ID != entry.ID || record.UserID != entry.UserID || !model.BeforeStorageDate(time.UnixMilli(record.CreatedAt), before) {
		return false, nil
	}
	account, err := os.OpenRoot(r.accountDir(entry.UserID))
	if err != nil {
		return false, err
	}
	defer account.Close()
	current, err := pushMessageHistoryEntry(account, *record)
	if err != nil || current != entry {
		return false, err
	}
	// Hide the complete archive atomically before removing its files.
	staged := removedMessagePrefix + uuid.NewString()
	if err := account.Rename(entry.ID, staged); err != nil {
		return false, err
	}
	return true, account.RemoveAll(staged)
}

// FinishHistoryCleanup resumes filesystem removal if the process stopped
// after hiding one of the confirmed cleanup candidates.
func (r *PushMessageRepo) FinishHistoryCleanup(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	root, err := os.OpenRoot(r.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()

	accounts, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	var failures []error
	for _, account := range accounts {
		if !account.IsDir() {
			continue
		}
		if err := ctx.Err(); err != nil {
			return errors.Join(append(failures, err)...)
		}
		dirs, err := fs.ReadDir(root.FS(), account.Name())
		if err != nil {
			failures = append(failures, err)
			continue
		}
		for _, dir := range dirs {
			suffix, staged := strings.CutPrefix(dir.Name(), removedMessagePrefix)
			id, err := uuid.Parse(suffix)
			if dir.IsDir() && staged && err == nil && id.String() == suffix {
				if err := root.RemoveAll(path.Join(account.Name(), dir.Name())); err != nil {
					failures = append(failures, err)
				}
			}
		}
	}
	return errors.Join(failures...)
}
