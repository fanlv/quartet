package storage

import (
	"context"
	"errors"
	"io/fs"
	"slices"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/pkg/safe"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

var ErrInventoryUnavailable = errors.New("storage inventory refresh is unavailable")

type inventoryState struct {
	mu           sync.Mutex
	ctx          context.Context
	dependencies func() []model.StorageItem
	snapshot     model.StorageInventory
	refreshing   bool
	repeat       bool
	cacheError   string
}

// StartInventory runs once before the listeners start. The cached snapshot
// loads immediately, while the first missing or overdue scan runs in the
// background with the server's lifetime.
func (s *Service) StartInventory(ctx context.Context, dependencies func() []model.StorageItem) error {
	memory, err := typepath.LocalMemoryDir()
	if err != nil {
		return err
	}
	state := &s.inventory
	state.ctx, state.dependencies = ctx, dependencies
	state.snapshot = model.StorageInventory{Root: memory, Items: []model.StorageItem{}}
	cached, err := repository.LoadStorageInventory()
	switch {
	case err != nil && !errors.Is(err, fs.ErrNotExist):
		state.cacheError = err.Error()
		logger.Warnf(ctx, "[storage] load inventory cache: %v", err)
	case cached.Root == memory && cached.ScannedAt != nil && cached.Items != nil:
		state.snapshot = cached
	}

	today := time.Now().Format(time.DateOnly)
	hasPushMessages := slices.ContainsFunc(state.snapshot.Items, func(item model.StorageItem) bool { return item.ID == PushMessagesID })
	if cached := state.snapshot.ScannedAt; cached == nil || cached.Local().Format(time.DateOnly) != today || !hasPushMessages {
		_ = s.RefreshInventory()
	}
	safe.Go(ctx, func() { s.scheduleInventory(ctx, today) })
	return nil
}

func (s *Service) Inventory() model.StorageOverview {
	state := &s.inventory
	state.mu.Lock()
	defer state.mu.Unlock()
	snapshot := state.snapshot
	snapshot.Items = slices.Clone(snapshot.Items)
	if snapshot.Items == nil {
		snapshot.Items = []model.StorageItem{}
	}
	return model.StorageOverview{
		StorageInventory: snapshot,
		Refreshing:       state.refreshing,
		Error:            state.cacheError,
	}
}

func (s *Service) RefreshInventory() error {
	return s.requestInventory(false)
}

// InventoryChanged queues a scan after a cleanup. If a scan was already
// underway it may have measured the old data, so run one more afterward.
func (s *Service) InventoryChanged() {
	_ = s.requestInventory(true)
}

func (s *Service) requestInventory(afterCleanup bool) error {
	state := &s.inventory
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.ctx == nil || state.ctx.Err() != nil {
		return ErrInventoryUnavailable
	}
	if state.refreshing {
		state.repeat = state.repeat || afterCleanup
		return nil
	}
	state.refreshing = true
	safe.Go(state.ctx, s.refreshInventory)
	return nil
}

func (s *Service) refreshInventory() {
	state := &s.inventory
	for {
		state.mu.Lock()
		previous := state.snapshot
		state.mu.Unlock()

		ctx := state.ctx
		next := scanInventory(ctx, previous.Root, state.dependencies())
		var cacheError string
		if ctx.Err() == nil {
			retainInventoryValues(&next, previous)
			if err := repository.SaveStorageInventory(next); err != nil {
				cacheError = err.Error()
				logger.Warnf(ctx, "[storage] save inventory cache: %v", err)
			}
		}

		state.mu.Lock()
		if ctx.Err() == nil {
			state.snapshot, state.cacheError = next, cacheError
		}
		again := state.repeat && ctx.Err() == nil
		state.repeat, state.refreshing = false, again
		state.mu.Unlock()
		if !again {
			return
		}
	}
}

func retainInventoryValues(next *model.StorageInventory, previous model.StorageInventory) {
	byID := make(map[string]model.StorageItem, len(previous.Items))
	for _, item := range previous.Items {
		byID[item.ID] = item
	}
	for i := range next.Items {
		item := &next.Items[i]
		if item.Error == "" || item.PathOnly {
			continue
		}
		old := byID[item.ID]
		if old.Kind != item.Kind || old.Path != item.Path || old.ResolvedPath != item.ResolvedPath ||
			old.Bytes == nil || old.Missing || (old.Error != "" && old.CachedAt == nil) {
			continue
		}
		item.Bytes = old.Bytes
		item.CachedAt = old.CachedAt
		if item.CachedAt == nil {
			item.CachedAt = previous.ScannedAt
		}
	}
}

func (s *Service) scheduleInventory(ctx context.Context, lastDay string) {
	for ctx.Err() == nil {
		now := time.Now()
		if today := now.Format(time.DateOnly); today != lastDay {
			_ = s.RefreshInventory()
			lastDay = today
		}
		timer := time.NewTimer(nextInventoryCheck(now))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func nextInventoryCheck(now time.Time) time.Duration {
	year, month, day := now.Date()
	midnight := time.Date(year, month, day+1, 0, 0, 0, 0, now.Location())
	if midnight.Day() == day {
		// A time zone can skip midnight when its offset moves forward.
		_, midnight = midnight.ZoneBounds()
	}
	if !midnight.After(now) {
		return time.Minute
	}
	// Recheck the calendar after a clock or time zone change.
	return min(midnight.Sub(now), time.Minute)
}
