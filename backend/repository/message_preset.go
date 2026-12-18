package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/fanlv/sophia/backend/types/model"
	typepath "github.com/fanlv/sophia/backend/types/path"
	"github.com/google/uuid"
)

const missingMessagePresetRevision = "missing"

var ErrMessagePresetConflict = errors.New("message preset configuration conflict")

type StoredMessagePresetConfig struct {
	Config   model.MessagePresetConfig
	Revision string
	File     string
}

type MessagePresetRepo interface {
	Get() (*StoredMessagePresetConfig, error)
	Save(expectedRevision string, config model.MessagePresetConfig) (*StoredMessagePresetConfig, error)
}

type fileMessagePresetRepo struct {
	file string
	mu   sync.Mutex
}

func NewMessagePresetRepo() (MessagePresetRepo, error) {
	dir, err := typepath.MessagePresetsDir()
	if err != nil {
		return nil, fmt.Errorf("resolve message presets directory: %w", err)
	}
	return &fileMessagePresetRepo{file: filepath.Join(dir, "messages.json")}, nil
}

func messagePresetRevision(raw []byte) string {
	sum := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func readMessagePresetConfig(file string) (*StoredMessagePresetConfig, error) {
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return &StoredMessagePresetConfig{
			Config:   model.MessagePresetConfig{SchemaVersion: model.MessagePresetSchemaVersion, Messages: []model.MessagePreset{}},
			Revision: missingMessagePresetRevision,
			File:     file,
		}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read message preset configuration %s: %w", file, err)
	}
	var config model.MessagePresetConfig
	if err := json.Unmarshal(raw, &config); err != nil {
		return nil, fmt.Errorf("parse message preset configuration %s: %w", file, err)
	}
	if config.SchemaVersion != model.MessagePresetSchemaVersion {
		return nil, fmt.Errorf("read message preset configuration %s: unsupported schemaVersion %d, expected %d", file, config.SchemaVersion, model.MessagePresetSchemaVersion)
	}
	if config.Messages == nil {
		config.Messages = []model.MessagePreset{}
	}
	return &StoredMessagePresetConfig{Config: config, Revision: messagePresetRevision(raw), File: file}, nil
}

func writeMessagePresetConfig(file string, config model.MessagePresetConfig) (*StoredMessagePresetConfig, error) {
	raw, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal message preset configuration %s: %w", file, err)
	}
	raw = append(raw, '\n')
	if err := AtomicWriteFile(file, raw, 0o600); err != nil {
		return nil, fmt.Errorf("write message preset configuration %s: %w", file, err)
	}
	return &StoredMessagePresetConfig{Config: config, Revision: messagePresetRevision(raw), File: file}, nil
}

func (r *fileMessagePresetRepo) Get() (*StoredMessagePresetConfig, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.load()
}

func (r *fileMessagePresetRepo) Save(expectedRevision string, config model.MessagePresetConfig) (*StoredMessagePresetConfig, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	current, err := r.load()
	if err != nil {
		return nil, err
	}
	if current.Revision != expectedRevision {
		return nil, fmt.Errorf("%w: file=%s expected revision=%q current revision=%q", ErrMessagePresetConflict, r.file, expectedRevision, current.Revision)
	}
	// An empty list still marks the migration as complete.
	return writeMessagePresetConfig(r.file, config)
}

func (r *fileMessagePresetRepo) load() (*StoredMessagePresetConfig, error) {
	stored, err := readMessagePresetConfig(r.file)
	if err != nil || stored.Revision != missingMessagePresetRevision {
		return stored, err
	}

	// Workspace files were already copied to the Agent directory by the
	// Agent migration. Later edits and deletions apply to those copies.
	dir := filepath.Dir(r.file)
	agentsDir := filepath.Join(dir, "agents")
	entries, err := os.ReadDir(agentsDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("list legacy message preset configurations %s: %w", agentsDir, err)
	}
	files := []string{filepath.Join(dir, "global.json")}
	for _, entry := range entries {
		if !entry.IsDir() && strings.EqualFold(filepath.Ext(entry.Name()), ".json") {
			files = append(files, filepath.Join(agentsDir, entry.Name()))
		}
	}

	seen := make(map[model.MessagePreset]struct{})
	usedIDs := make(map[string]struct{})
	foundLegacy := false
	for _, file := range files {
		legacy, err := readMessagePresetConfig(file)
		if err != nil {
			return nil, err
		}
		if legacy.Revision == missingMessagePresetRevision {
			continue
		}
		foundLegacy = true
		for _, preset := range legacy.Config.Messages {
			key := preset
			key.ID = ""
			if _, exists := seen[key]; exists {
				continue
			}
			if _, exists := usedIDs[preset.ID]; exists || strings.TrimSpace(preset.ID) == "" {
				preset.ID = "preset-" + uuid.NewString()
			}
			seen[key] = struct{}{}
			usedIDs[preset.ID] = struct{}{}
			stored.Config.Messages = append(stored.Config.Messages, preset)
		}
	}
	if !foundLegacy {
		return stored, nil
	}
	return writeMessagePresetConfig(r.file, stored.Config)
}
