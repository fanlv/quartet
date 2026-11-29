package storage

import (
	"context"
	"fmt"
	"io/fs"
	"os"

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
	if !managedBackendLog(info) {
		return item, nil
	}
	item.Path = backendLogPath
	if outputAppends() {
		item.CleanupBytes = &size
	}
	var launcherLogs []model.StorageItem
	for _, entry := range []struct{ id, path string }{
		{"watchdog-log", "/tmp/quartet-watchdog.log"},
		{"restart-log", "/tmp/quartet-restart.log"},
		{"web-restart-log", "/tmp/quartet-web-restart.log"},
	} {
		log := model.StorageItem{ID: entry.id, Kind: dependencyStorage, Path: entry.path}
		measure(context.Background(), &log, nil)
		if !log.Missing {
			launcherLogs = append(launcherLogs, log)
		}
	}
	return item, launcherLogs
}

func managedBackendLog(output fs.FileInfo) bool {
	// Compare against the descriptor already held by the running service.
	// A stale log, externally rotated file, or symlink is not a cleanup target.
	current, err := os.Lstat(backendLogPath)
	return err == nil && current.Mode().IsRegular() && os.SameFile(current, output) && singleLink(current)
}

func clearBackendLog(result *model.StorageCleanupResult) error {
	info, err := os.Stdout.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !managedBackendLog(info) || !outputAppends() {
		return fmt.Errorf("cleanup requires the running backend to append to %s", backendLogPath)
	}
	if info.Size() == 0 {
		return nil
	}
	if err := os.Stdout.Truncate(0); err != nil {
		return fmt.Errorf("truncate %s: %w", backendLogPath, err)
	}
	result.RemovedBytes = info.Size()
	result.RemovedFiles = 1
	return nil
}
