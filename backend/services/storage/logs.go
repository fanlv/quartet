package storage

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/fanlv/quartet/backend/types/model"
)

const backendLogPath = "/tmp/quartet-backend.log"

func logInventory() (model.StorageItem, []model.StorageItem) {
	item := model.StorageItem{ID: BackendLogID, Kind: managedStorage}
	info, err := os.Stdout.Stat()
	if err != nil {
		item.Error = err.Error()
		return item, nil
	}
	if !info.Mode().IsRegular() {
		return item, nil
	}
	item.Path = outputPath()
	size := info.Size()
	item.Bytes = &size
	if path := managedBackendLog(item.Path, info); path != "" {
		item.Path = path
		item.CleanupBytes = &size
	}
	if item.Path != backendLogPath {
		return item, nil
	}
	var launcherLogs []model.StorageItem
	for _, entry := range []struct{ id, path string }{
		{"watchdog-log", "/tmp/quartet-watchdog.log"},
		{"restart-log", "/tmp/quartet-restart.log"},
		{"web-restart-log", "/tmp/quartet-web-restart.log"},
	} {
		log := model.StorageItem{ID: entry.id, Kind: dependencyStorage, Path: entry.path}
		file, err := os.Lstat(entry.path)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			log.Error = err.Error()
		} else if file.Mode().IsRegular() {
			logSize := file.Size()
			log.Bytes = &logSize
		}
		launcherLogs = append(launcherLogs, log)
	}
	return item, launcherLogs
}

func managedBackendLog(path string, output fs.FileInfo) string {
	// Compare against the descriptor already held by the running service.
	// A stale log, externally rotated file, or symlink is not a cleanup target.
	if !output.Mode().IsRegular() || !outputAppends() {
		return ""
	}
	for _, candidate := range []string{backendLogPath, path} {
		if !filepath.IsAbs(candidate) || filepath.Base(candidate) != filepath.Base(backendLogPath) {
			continue
		}
		info, err := os.Lstat(candidate)
		if err == nil && info.Mode().IsRegular() && os.SameFile(info, output) && singleLink(info) {
			return candidate
		}
	}
	return ""
}

func clearBackendLog(result *model.StorageCleanupResult) error {
	info, err := os.Stdout.Stat()
	if err != nil {
		return err
	}
	path := managedBackendLog(outputPath(), info)
	if path == "" {
		return fmt.Errorf("cleanup requires the running backend to append to its %s file", filepath.Base(backendLogPath))
	}
	if info.Size() == 0 {
		return nil
	}
	if err := os.Stdout.Truncate(0); err != nil {
		return fmt.Errorf("truncate %s: %w", path, err)
	}
	result.RemovedBytes = info.Size()
	result.RemovedFiles = 1
	return nil
}
