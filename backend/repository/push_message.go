package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

type PushMessageRecord struct {
	model.PushMessageSummary
	UserID      string `json:"userId"`
	Fingerprint string `json:"fingerprint"`
	AlertTitle  string `json:"alertTitle"`
	AlertBody   string `json:"alertBody"`
}

// PushMessageRepo keeps the archive separate from the expiring delivery queue.
// Each message is immutable, and reading a list never opens the message bodies.
type PushMessageRepo struct {
	dir string
	mu  sync.Mutex
}

func NewPushMessageRepo() (*PushMessageRepo, error) {
	dir, err := typepath.TaskPushStateDir()
	if err != nil {
		return nil, err
	}
	return &PushMessageRepo{dir: filepath.Join(dir, "messages")}, nil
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

func (r *PushMessageRepo) List(userID string) ([]PushMessageRecord, error) {
	return readPushMessageRecords(r.accountDir(userID), time.Time{})
}

// Recent recovers messages if the process stopped after archiving one and
// before persisting its delivery queue entry.
func (r *PushMessageRepo) Recent(after time.Time) ([]PushMessageRecord, error) {
	accounts, err := os.ReadDir(r.dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var records []PushMessageRecord
	for _, account := range accounts {
		if !account.IsDir() {
			continue
		}
		items, err := readPushMessageRecords(filepath.Join(r.dir, account.Name()), after)
		if err != nil {
			return nil, err
		}
		records = append(records, items...)
	}
	return records, nil
}

func readPushMessageRecords(account string, after time.Time) ([]PushMessageRecord, error) {
	dirs, err := os.ReadDir(account)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var records []PushMessageRecord
	for _, dir := range dirs {
		if !dir.IsDir() || len(dir.Name()) != 36 {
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
		records = append(records, *record)
	}
	return records, nil
}
