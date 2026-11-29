package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

const (
	managedStorage    = "quartet"
	dependencyStorage = "dependency"
	CacheID           = "cache"
	BackendLogID      = "backend-log"
)

type Service struct {
	cleanupMu sync.Mutex
	iconMu    sync.RWMutex
}

// WithIconCache serializes cache reads and writes with manual cleanup.
func (s *Service) WithIconCache(use func()) {
	s.iconMu.RLock()
	defer s.iconMu.RUnlock()
	use()
}

type location struct {
	id      string
	resolve func() (string, error)
}

func managedLocations() []location {
	return []location{
		{CacheID, typepath.QuartetCacheDir},
		{"configuration", typepath.QuartetConfigDir},
		{"tasks", func() (string, error) { return typepath.LocalWorkspacesDir(), nil }},
		{"uploads", typepath.UploadsDir},
		{"im", func() (string, error) { return filepath.Dir(typepath.IMJobMappingDir()), nil }},
		{"wechat", func() (string, error) { return filepath.Dir(typepath.WeChatAccountsDir()), nil }},
		{"user-input", func() (string, error) { return typepath.UserInputDir(), nil }},
		{"data", typepath.QuartetDataDir},
		{"usage", typepath.UsageStatsDir},
		{"state", typepath.QuartetStateDir},
		{"secrets", func() (string, error) {
			root, err := typepath.QuartetRuntimeDir()
			return filepath.Join(root, "secrets"), err
		}},
		{"temporary", typepath.QuartetTmpDir},
	}
}

// Overview scans only the server's configured storage. Other directories can
// overlap the managed locations, so they remain separate from Quartet's total.
func (s *Service) Overview(ctx context.Context, dependencies []model.StorageItem) (model.StorageOverview, error) {
	memory, err := typepath.LocalMemoryDir()
	if err != nil {
		return model.StorageOverview{}, err
	}
	report := model.StorageOverview{Root: memory, Items: make([]model.StorageItem, 0)}
	managedCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	dataChildren := make(map[string]bool)
	for _, loc := range managedLocations() {
		path, err := loc.resolve()
		item := model.StorageItem{ID: loc.id, Kind: managedStorage, Path: path}
		if err != nil {
			item.Error = err.Error()
		} else {
			switch loc.id {
			case "tasks", "uploads", "im", "wechat", "user-input":
				dataChildren[filepath.Base(path)] = true
				measure(managedCtx, &item, nil)
			case "data":
				measure(managedCtx, &item, dataChildren)
			case CacheID:
				measureCache(managedCtx, memory, &item)
			default:
				measure(managedCtx, &item, nil)
			}
		}
		report.Items = append(report.Items, item)
	}
	log, launcherLogs := logInventory()
	report.Items = append(report.Items, log)
	report.Items = append(report.Items, launcherLogs...)

	// A workspace can be an entire home directory or a mounted volume.
	// Bound optional scans independently so that they cannot crowd out the
	// inventory of the instance itself.
	dependencyCtx, cancelDependencies := context.WithTimeout(ctx, 4*time.Second)
	defer cancelDependencies()
	measureDependencies(dependencyCtx, dependencies)
	report.Items = append(report.Items, dependencies...)
	return report, nil
}

func measureDependencies(ctx context.Context, items []model.StorageItem) {
	var scans sync.WaitGroup
	scans.Add(min(4, len(items)))
	jobs := make(chan *model.StorageItem)
	for range min(4, len(items)) {
		go func() {
			defer scans.Done()
			for item := range jobs {
				if item.Path == "" || item.Error != "" {
					continue
				}
				scanCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
				measure(scanCtx, item, nil)
				cancel()
			}
		}()
	}
	for i := range items {
		items[i].Kind = dependencyStorage
		jobs <- &items[i]
	}
	close(jobs)
	scans.Wait()
}

func measure(ctx context.Context, item *model.StorageItem, excluded map[string]bool) {
	if err := ctx.Err(); err != nil {
		item.Error = fmt.Errorf("scan %s: %w", item.Path, err).Error()
		return
	}
	absolute, err := filepath.Abs(item.Path)
	if err != nil {
		item.Error = err.Error()
		return
	}
	item.Path = absolute
	realPath, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		setScanError(item, err)
		return
	}
	if realPath != absolute {
		item.ResolvedPath = realPath
	}
	info, err := os.Stat(realPath)
	if err != nil {
		setScanError(item, err)
		return
	}
	if info.Mode().IsRegular() {
		size := info.Size()
		item.Bytes = &size
		return
	}
	if !info.IsDir() {
		item.Error = fmt.Sprintf("scan %s: expected a regular file or directory", item.Path)
		return
	}
	root, err := os.OpenRoot(realPath)
	if err != nil {
		setScanError(item, err)
		return
	}
	defer root.Close()
	var size int64
	err = walkFiles(ctx, root, excluded, func(_ string, info fs.FileInfo) {
		size += info.Size()
	})
	item.Bytes = &size
	if err != nil {
		item.Error = err.Error()
	}
}

func setScanError(item *model.StorageItem, err error) {
	if errors.Is(err, fs.ErrNotExist) {
		zero := int64(0)
		item.Bytes, item.Missing = &zero, true
		return
	}
	item.Error = err.Error()
}

func walkFiles(ctx context.Context, root *os.Root, excluded map[string]bool, visit func(string, fs.FileInfo)) error {
	var failures []error
	err := fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if errors.Is(err, fs.ErrNotExist) {
			// Records may be atomically replaced or removed during a scan.
			return nil
		}
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", filepath.Join(root.Name(), filepath.FromSlash(name)), err))
			return nil
		}
		if excluded[name] {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		info, err := entry.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			failures = append(failures, err)
			return nil
		}
		if info.Mode().IsRegular() {
			visit(name, info)
		}
		return nil
	})
	if err := errors.Join(append(failures, err)...); err != nil {
		return fmt.Errorf("scan %s: %w", root.Name(), err)
	}
	return nil
}
