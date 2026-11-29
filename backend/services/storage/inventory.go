package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/user"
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
	inventory inventoryState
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
		{TasksID, func() (string, error) { return typepath.LocalWorkspacesDir(), nil }},
		{UploadsID, typepath.UploadsDir},
		{PushMessagesID, typepath.PushMessagesDir},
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

// scanInventory keeps dependency sizes separate from Quartet's total because
// dependency directories can overlap the managed locations.
func scanInventory(ctx context.Context, memory string, dependencies []model.StorageItem) model.StorageInventory {
	locations := managedLocations()
	managed := make([]model.StorageItem, len(locations))
	var scans []func(context.Context)
	dataChildren := make(map[string]bool)
	archive, _ := typepath.PushMessagesDir()
	for i, loc := range locations {
		path, err := loc.resolve()
		item := &managed[i]
		*item = model.StorageItem{ID: loc.id, Kind: managedStorage, Path: path}
		if err != nil {
			item.Error = err.Error()
			continue
		}
		switch loc.id {
		case TasksID, UploadsID, "im", "wechat", "user-input":
			dataChildren[filepath.Base(path)] = true
		}
		scans = append(scans, func(ctx context.Context) {
			switch loc.id {
			case "data":
				measure(ctx, item, dataChildren)
			case "state":
				relative, _ := filepath.Rel(item.Path, archive)
				measure(ctx, item, map[string]bool{filepath.ToSlash(relative): true})
			case CacheID:
				measureCache(ctx, memory, item)
			default:
				measure(ctx, item, nil)
			}
		})
	}
	scans = append(scans, dependencyScans(dependencies)...)
	runInventoryScans(ctx, scans)

	log, launcherLogs := logInventory()
	items := append(managed, log)
	items = append(items, launcherLogs...)
	items = append(items, dependencies...)
	finished := time.Now().UTC().Truncate(time.Second)
	return model.StorageInventory{Root: memory, Items: items, ScannedAt: &finished}
}

func runInventoryScans(ctx context.Context, scans []func(context.Context)) {
	var workers sync.WaitGroup
	jobs := make(chan func(context.Context))
	for range min(4, len(scans)) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for scan := range jobs {
				scanCtx, cancel := context.WithTimeout(ctx, time.Minute)
				scan(scanCtx)
				cancel()
			}
		}()
	}
	defer workers.Wait()
	defer close(jobs)
	for _, scan := range scans {
		select {
		case <-ctx.Done():
			return
		case jobs <- scan:
		}
	}
}

func dependencyScans(items []model.StorageItem) []func(context.Context) {
	home, _ := os.UserHomeDir()
	homePaths := []string{home}
	if account, err := user.Current(); err == nil && account.HomeDir != home {
		homePaths = append(homePaths, account.HomeDir)
	}
	var homes []string
	for _, home := range homePaths {
		if filepath.IsAbs(home) {
			if resolved, err := filepath.EvalSymlinks(home); err == nil {
				homes = append(homes, resolved)
			}
		}
	}

	var scans []func(context.Context)
	byPath := make(map[string][]*model.StorageItem)
	for i := range items {
		item := &items[i]
		item.Kind = dependencyStorage
		if item.Path == "" || item.Error != "" {
			continue
		}
		realPath := resolveStoragePath(item)
		if realPath == "" {
			continue
		}
		// The default workspace points at the user's home. Walking that
		// folder or its ancestors would include unrelated personal files.
		if isBroadStoragePath(realPath, homes) {
			item.PathOnly = true
			continue
		}
		if len(byPath[realPath]) == 0 {
			scans = append(scans, func(ctx context.Context) {
				group := byPath[realPath]
				first := group[0]
				measureResolved(ctx, first, realPath, nil)
				for _, alias := range group[1:] {
					alias.Bytes, alias.Missing, alias.Error = first.Bytes, first.Missing, first.Error
				}
			})
		}
		byPath[realPath] = append(byPath[realPath], item)
	}
	return scans
}

func isBroadStoragePath(path string, homes []string) bool {
	if filepath.Dir(path) == path {
		return true
	}
	for _, home := range homes {
		if rel, err := filepath.Rel(path, home); err == nil && filepath.IsLocal(rel) {
			return true
		}
	}
	return false
}

func resolveStoragePath(item *model.StorageItem) string {
	absolute, err := filepath.Abs(item.Path)
	if err != nil {
		item.Error = err.Error()
		return ""
	}
	item.Path = absolute
	realPath, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		setScanError(item, err)
		return ""
	}
	if realPath != absolute {
		item.ResolvedPath = realPath
	}
	return realPath
}

func measure(ctx context.Context, item *model.StorageItem, excluded map[string]bool) {
	if realPath := resolveStoragePath(item); realPath != "" {
		measureResolved(ctx, item, realPath, excluded)
	}
}

func measureResolved(ctx context.Context, item *model.StorageItem, realPath string, excluded map[string]bool) {
	if err := ctx.Err(); err != nil {
		item.Error = fmt.Errorf("scan %s: %w", realPath, err).Error()
		return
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
