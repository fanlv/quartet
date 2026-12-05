package handler

import (
	"fmt"
	"sync"
)

type aiProviderExecutionGate struct {
	mu      sync.Mutex
	entries map[string]*aiProviderExecutionEntry
}

type aiProviderExecutionEntry struct {
	cond          *sync.Cond
	readers       int
	managementOps int
	deleting      bool
	maintenance   bool
}

func newAIProviderExecutionGate() *aiProviderExecutionGate {
	return &aiProviderExecutionGate{entries: make(map[string]*aiProviderExecutionEntry)}
}

func (g *aiProviderExecutionGate) entry(aiProviderID string) *aiProviderExecutionEntry {
	entry := g.entries[aiProviderID]
	if entry == nil {
		entry = &aiProviderExecutionEntry{}
		entry.cond = sync.NewCond(&g.mu)
		g.entries[aiProviderID] = entry
	}
	return entry
}

func (g *aiProviderExecutionGate) acquireExecution(aiProviderID string) (func(), bool) {
	return g.acquire(aiProviderID, false)
}

func (g *aiProviderExecutionGate) acquireManagement(aiProviderID string) (func(), bool) {
	return g.acquire(aiProviderID, true)
}

func (g *aiProviderExecutionGate) acquire(aiProviderID string, management bool) (func(), bool) {
	if g == nil || aiProviderID == "" {
		return func() {}, true
	}
	g.mu.Lock()
	entry := g.entry(aiProviderID)
	if entry.deleting || entry.maintenance {
		g.mu.Unlock()
		return nil, false
	}
	entry.readers++
	if management {
		entry.managementOps++
	}
	g.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			entry.readers--
			if management {
				entry.managementOps--
			}
			if entry.readers == 0 {
				entry.cond.Broadcast()
			}
			g.mu.Unlock()
		})
	}, true
}

func (g *aiProviderExecutionGate) beginMaintenance(aiProviderID string, force bool) (func(), error) {
	g.mu.Lock()
	entry := g.entry(aiProviderID)
	if entry.managementOps > 0 {
		managementOps := entry.managementOps
		g.mu.Unlock()
		return nil, fmt.Errorf("AI Provider %q is busy (%d configuration or installation operations); finish them before switching accounts", aiProviderID, managementOps)
	}
	if entry.deleting || entry.maintenance || entry.readers > 0 && !force {
		readers := entry.readers
		g.mu.Unlock()
		return nil, fmt.Errorf("AI Provider %q is busy (%d active execution, authentication or management operations); finish them before switching accounts", aiProviderID, readers)
	}
	entry.maintenance = true
	g.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() { g.mu.Lock(); entry.maintenance = false; entry.cond.Broadcast(); g.mu.Unlock() })
	}, nil
}

func (g *aiProviderExecutionGate) beginDelete(aiProviderID string) (func(bool), bool) {
	if g == nil || aiProviderID == "" {
		return func(bool) {}, true
	}
	g.mu.Lock()
	entry := g.entry(aiProviderID)
	if entry.deleting {
		// Management operations are serialized by the catalog transaction lock.
		// A deleting entry here therefore represents a retry/resume after an
		// earlier destructive cleanup failure, not a concurrent delete.
		g.mu.Unlock()
		return func(bool) {}, true
	}
	entry.deleting = true
	g.mu.Unlock()
	var once sync.Once
	return func(keepBlocked bool) {
		once.Do(func() {
			g.mu.Lock()
			entry.deleting = keepBlocked
			entry.cond.Broadcast()
			g.mu.Unlock()
		})
	}, true
}

func (g *aiProviderExecutionGate) waitForExecutions(aiProviderID string) {
	if g == nil || aiProviderID == "" {
		return
	}
	g.mu.Lock()
	entry := g.entry(aiProviderID)
	for entry.readers > 0 {
		entry.cond.Wait()
	}
	g.mu.Unlock()
}

func (g *aiProviderExecutionGate) allow(aiProviderID string) {
	if g == nil || aiProviderID == "" {
		return
	}
	g.mu.Lock()
	entry := g.entry(aiProviderID)
	entry.deleting = false
	entry.cond.Broadcast()
	g.mu.Unlock()
}
