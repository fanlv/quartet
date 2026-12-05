package repository

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/fanlv/quartet/backend/pkg/fileserver"
	fsmodel "github.com/fanlv/quartet/backend/pkg/fileserver/model"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/path"
)

type AIProviderCatalogRepo interface {
	Load(ctx context.Context) (*model.AIProviderCatalogSnapshot, error)
	Save(ctx context.Context, snapshot *model.AIProviderCatalogSnapshot) error
}

type fileAIProviderCatalogRepo struct {
	filePath string
	sandbox  fileserver.FileManager
	mu       sync.RWMutex
}

func NewAIProviderCatalogRepo() (AIProviderCatalogRepo, error) {
	filePath, err := path.AIProviderCatalogFile()
	if err != nil {
		return nil, fmt.Errorf("get AI Provider catalog path failed: %w", err)
	}
	return &fileAIProviderCatalogRepo{
		filePath: filePath,
		sandbox:  fileserver.GetFileManager(),
	}, nil
}

func (r *fileAIProviderCatalogRepo) Load(ctx context.Context) (*model.AIProviderCatalogSnapshot, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()

	file := r.filePath
	result, err := r.sandbox.FileRead(&fsmodel.FileReadRequest{File: file})
	if errors.Is(err, os.ErrNotExist) {
		file = filepath.Join(filepath.Dir(file), "agents.json")
		result, err = r.sandbox.FileRead(&fsmodel.FileReadRequest{File: file})
	}
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return emptyAIProviderCatalogSnapshot(), nil
		}
		return nil, fmt.Errorf("read AI Provider catalog %q failed: %w", file, err)
	}

	var snapshot model.AIProviderCatalogSnapshot
	if err := model.UnmarshalProviderJSON([]byte(result.Content), &snapshot); err != nil {
		backupCorruptFile(ctx, file, err)
		return nil, fmt.Errorf("unmarshal AI Provider catalog %q failed: %w", file, err)
	}
	if snapshot.Version != model.AIProviderCatalogVersion {
		return nil, fmt.Errorf(
			"unsupported AI Provider catalog version in %q: got=%d want=%d",
			file,
			snapshot.Version,
			model.AIProviderCatalogVersion,
		)
	}
	if snapshot.AIProviders == nil {
		snapshot.AIProviders = []model.CustomAIProvider{}
	}
	if snapshot.BuiltinRevisions == nil {
		snapshot.BuiltinRevisions = make(map[string][]model.AIProviderRuntimeRevision)
	}
	return &snapshot, nil
}

func (r *fileAIProviderCatalogRepo) Save(ctx context.Context, snapshot *model.AIProviderCatalogSnapshot) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if snapshot == nil {
		return fmt.Errorf("save AI Provider catalog failed: snapshot is nil")
	}
	if snapshot.Version != model.AIProviderCatalogVersion {
		return fmt.Errorf(
			"save AI Provider catalog failed: unsupported version got=%d want=%d",
			snapshot.Version,
			model.AIProviderCatalogVersion,
		)
	}
	data, err := json.MarshalIndent(snapshot, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal AI Provider catalog failed: %w", err)
	}
	if err := AtomicWriteFile(r.filePath, data, 0o600); err != nil {
		return fmt.Errorf("save AI Provider catalog %q failed: %w", r.filePath, err)
	}
	return nil
}

func emptyAIProviderCatalogSnapshot() *model.AIProviderCatalogSnapshot {
	return &model.AIProviderCatalogSnapshot{
		Version:          model.AIProviderCatalogVersion,
		AIProviders:      []model.CustomAIProvider{},
		BuiltinRevisions: make(map[string][]model.AIProviderRuntimeRevision),
	}
}
