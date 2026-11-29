package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

var (
	ErrInvalidTarget = errors.New("invalid storage cleanup target")
	ErrCleanupBusy   = errors.New("storage cleanup is already running")
	iconCacheFile    = regexp.MustCompile(`^[0-9a-f]{64}\.(data|meta)$`)
)

type cacheFiles struct {
	probe string
	icons string
	media string
}

func cacheFileNames() (cacheFiles, error) {
	probe, err := typepath.ACPProbeCacheFile()
	if err != nil {
		return cacheFiles{}, err
	}
	icons, err := typepath.IconCacheDir()
	if err != nil {
		return cacheFiles{}, err
	}
	media, err := typepath.IMMediaCacheDir()
	if err != nil {
		return cacheFiles{}, err
	}
	return cacheFiles{filepath.Base(probe), filepath.Base(icons), filepath.Base(media)}, nil
}

func (files cacheFiles) contains(name string) bool {
	dir, base := filepath.Split(filepath.FromSlash(name))
	return name == files.probe ||
		(dir == files.icons+string(os.PathSeparator) && iconCacheFile.MatchString(base)) ||
		strings.HasPrefix(name, files.media+"/")
}

func measureCache(ctx context.Context, memory string, item *model.StorageItem) {
	files, err := cacheFileNames()
	if err != nil {
		item.Error = err.Error()
		return
	}
	root, err := openCacheRoot(memory, item.Path)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			measure(ctx, item, nil)
			item.Error = errors.Join(err, errorFromScan(item.Error)).Error()
		} else {
			setScanError(item, err)
		}
		return
	}
	defer root.Close()
	var size, reclaimable int64
	err = walkFiles(ctx, root, nil, func(name string, info fs.FileInfo) error {
		size += info.Size()
		if files.contains(name) {
			reclaimable += info.Size()
		}
		return nil
	})
	item.Bytes = &size
	item.CleanupBytes = &reclaimable
	if err != nil {
		item.Error = err.Error()
	}
}

func errorFromScan(detail string) error {
	if detail == "" {
		return nil
	}
	return errors.New(detail)
}

// Open the configured cache one component at a time. Cache directories must
// be real directories inside LOCAL_MEMORY. Verify their identities after
// opening so a concurrent rename or link replacement cannot retarget cleanup.
func openCacheRoot(memory, cache string) (*os.Root, error) {
	relative, err := filepath.Rel(memory, cache)
	if err != nil || relative == "." || !filepath.IsLocal(relative) {
		return nil, fmt.Errorf("cache path %s is outside %s", cache, memory)
	}
	root, err := os.OpenRoot(memory)
	if err != nil {
		return nil, err
	}
	for _, part := range strings.Split(relative, string(os.PathSeparator)) {
		child, err := openCacheChild(root, part)
		root.Close()
		if err != nil {
			return nil, err
		}
		root = child
	}
	return root, nil
}

func openCacheChild(parent *os.Root, name string) (*os.Root, error) {
	expected, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(parent.Name(), name)
	if !expected.IsDir() {
		return nil, fmt.Errorf("cleanup requires a real directory at %s", path)
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	actual, err := child.Stat(".")
	if err == nil && !os.SameFile(expected, actual) {
		err = fmt.Errorf("cache directory changed while opening %s", path)
	}
	if err != nil {
		child.Close()
		return nil, err
	}
	return child, nil
}

func (s *Service) Cleanup(ctx context.Context, ids []string) ([]model.StorageCleanupResult, error) {
	if len(ids) == 0 {
		return nil, fmt.Errorf("%w: select at least one item", ErrInvalidTarget)
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id != CacheID && id != BackendLogID {
			return nil, fmt.Errorf("%w: %q", ErrInvalidTarget, id)
		}
		if seen[id] {
			return nil, fmt.Errorf("%w: duplicate item %q", ErrInvalidTarget, id)
		}
		seen[id] = true
	}
	if !s.cleanupMu.TryLock() {
		return nil, ErrCleanupBusy
	}
	defer s.cleanupMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	results := make([]model.StorageCleanupResult, 0, len(ids))
	for _, id := range ids {
		result := model.StorageCleanupResult{ID: id}
		var err error
		if ctx.Err() != nil {
			err = ctx.Err()
		} else if id == CacheID {
			err = s.clearCache(ctx, &result)
		} else {
			err = clearBackendLog(&result)
		}
		if err != nil {
			result.Error = err.Error()
		}
		results = append(results, result)
	}
	return results, nil
}

func (s *Service) clearCache(ctx context.Context, result *model.StorageCleanupResult) error {
	memory, err := typepath.LocalMemoryDir()
	if err != nil {
		return err
	}
	cache, err := typepath.QuartetCacheDir()
	if err != nil {
		return err
	}
	files, err := cacheFileNames()
	if err != nil {
		return err
	}
	root, err := openCacheRoot(memory, cache)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	var failures []error
	err = walkFiles(ctx, root, nil, func(name string, info fs.FileInfo) error {
		if !files.contains(name) {
			return nil
		}
		remove := func() {
			// Recheck the entry after acquiring the icon lock. Other writers
			// may also have atomically replaced the file since it was listed.
			current, err := root.Lstat(name)
			if err == nil && current.Mode().IsRegular() && os.SameFile(info, current) {
				err = root.Remove(name)
				if err == nil {
					result.RemovedBytes += current.Size()
					result.RemovedFiles++
				}
			}
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				failures = append(failures, err)
			}
		}
		if strings.HasPrefix(name, files.icons+"/") {
			s.iconMu.Lock()
			remove()
			s.iconMu.Unlock()
		} else {
			remove()
		}
		return nil
	})
	return errors.Join(append(failures, err)...)
}
