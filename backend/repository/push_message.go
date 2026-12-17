package repository

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/fanlv/sophia/backend/pkg/fileserver"
	"github.com/fanlv/sophia/backend/types/model"
	typepath "github.com/fanlv/sophia/backend/types/path"
	"github.com/google/uuid"
)

type PushMessageRecord struct {
	model.PushMessageSummary
	UserID      string `json:"userId"`
	Fingerprint string `json:"fingerprint"`
	AlertTitle  string `json:"alertTitle"`
	AlertBody   string `json:"alertBody"`
}

// PushMessageRepo keeps the archive separate from the expiring delivery queue.
// Message bodies are immutable, and listing the archive reads only metadata.
type PushMessageRepo struct {
	dir string
	mu  sync.Mutex
}

func NewPushMessageRepo() (*PushMessageRepo, error) {
	dir, err := typepath.PushMessagesDir()
	if err != nil {
		return nil, err
	}
	return &PushMessageRepo{dir: dir}, nil
}

func (r *PushMessageRepo) accountDir(userID string) string {
	digest := sha256.Sum256([]byte(userID))
	return filepath.Join(r.dir, hex.EncodeToString(digest[:]))
}

func (r *PushMessageRepo) Record(userID, id string) (*PushMessageRecord, error) {
	return readJSONFile[PushMessageRecord](filepath.Join(r.accountDir(userID), id, "message.json"))
}

func (r *PushMessageRepo) Content(userID, id string) ([]byte, error) {
	return os.ReadFile(filepath.Join(r.accountDir(userID), id, "content.md"))
}

func (r *PushMessageRepo) OpenContent(userID, id string) (*os.File, error) {
	dir := filepath.Join(r.accountDir(userID), id)
	return fileserver.NewRootFileReader(dir).FileDownload(filepath.Join(dir, "content.md"))
}

func (r *PushMessageRepo) MarkRead(userID, id string, read model.PushMessageReadRequest) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	record, err := r.Record(userID, id)
	if err != nil {
		return 0, err
	}
	if record.CreatedAt != read.CreatedAt {
		return 0, os.ErrNotExist
	}
	if record.ReadAt != 0 && record.ReadAt <= read.ReadAt {
		return record.ReadAt, nil
	}
	record.ReadAt = read.ReadAt
	if err := writeJSONFile(filepath.Join(r.accountDir(userID), id, "message.json"), record, 0o600); err != nil {
		return 0, err
	}
	return record.ReadAt, nil
}

// Store publishes metadata and body together. A concurrent retry gets the
// original record so the service can check that the idempotency key was reused
// with the same input.
func (r *PushMessageRepo) Store(record PushMessageRecord, content string) (*PushMessageRecord, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	existing, err := r.Record(record.UserID, record.ID)
	if !errors.Is(err, os.ErrNotExist) {
		return existing, err
	}

	account := r.accountDir(record.UserID)
	if err := os.MkdirAll(account, 0o700); err != nil {
		return nil, err
	}
	temp, err := os.MkdirTemp(account, ".pending-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(temp)
	if err := AtomicWriteFile(filepath.Join(temp, "content.md"), []byte(content), 0o600); err != nil {
		return nil, err
	}
	if err := writeJSONFile(filepath.Join(temp, "message.json"), record, 0o600); err != nil {
		return nil, err
	}
	if err := os.Rename(temp, filepath.Join(account, record.ID)); err != nil {
		return nil, err
	}
	if dir, err := os.Open(account); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return &record, nil
}

func (r *PushMessageRepo) List(ctx context.Context, userID string) ([]PushMessageRecord, error) {
	return r.readRecords(ctx, r.accountDir(userID), time.Time{})
}

// Recent recovers messages if the process stopped after archiving one and
// before persisting its delivery queue entry.
func (r *PushMessageRepo) Recent(ctx context.Context, after time.Time) ([]PushMessageRecord, error) {
	accounts, err := os.ReadDir(r.dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var records []PushMessageRecord
	for _, account := range accounts {
		if !account.IsDir() || len(account.Name()) != sha256.Size*2 {
			continue
		}
		items, err := r.readRecords(ctx, filepath.Join(r.dir, account.Name()), after)
		if err != nil {
			return nil, err
		}
		records = append(records, items...)
	}
	return records, nil
}

func (r *PushMessageRepo) readRecords(ctx context.Context, account string, after time.Time) ([]PushMessageRecord, error) {
	dirs, err := os.ReadDir(account)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var records []PushMessageRecord
	for _, dir := range dirs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		id, parseErr := uuid.Parse(dir.Name())
		if !dir.IsDir() || parseErr != nil || id.String() != dir.Name() {
			continue
		}
		if !after.IsZero() {
			info, err := dir.Info()
			if err != nil {
				return nil, err
			}
			if info.ModTime().Before(after) {
				continue
			}
		}
		record, err := readJSONFile[PushMessageRecord](filepath.Join(account, dir.Name(), "message.json"))
		if err != nil {
			return nil, err
		}
		if record.ID != dir.Name() || r.accountDir(record.UserID) != account {
			return nil, errors.New("push message record does not match its archive location: " + filepath.Join(account, dir.Name()))
		}
		records = append(records, *record)
	}
	return records, nil
}
