package model

import "time"

type StorageItem struct {
	ID           string     `json:"id"`
	Kind         string     `json:"kind"`
	Name         string     `json:"name,omitempty"`
	Path         string     `json:"path,omitempty"`
	ResolvedPath string     `json:"resolvedPath,omitempty"`
	Bytes        *int64     `json:"bytes"`
	CleanupBytes *int64     `json:"cleanupBytes,omitempty"`
	Missing      bool       `json:"missing,omitempty"`
	PathOnly     bool       `json:"pathOnly,omitempty"`
	CachedAt     *time.Time `json:"cachedAt,omitempty"`
	Error        string     `json:"error,omitempty"`
}

type StorageInventory struct {
	Root      string        `json:"root"`
	Items     []StorageItem `json:"items"`
	ScannedAt *time.Time    `json:"scannedAt,omitempty"`
}

type StorageOverview struct {
	StorageInventory
	Code       int                       `json:"code"`
	Refreshing bool                      `json:"refreshing"`
	Error      string                    `json:"error,omitempty"`
	Workspaces []StorageCleanupWorkspace `json:"workspaces"`
}

type StorageCleanupWorkspace struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type StorageCleanupRequest struct {
	IDs []string `json:"ids"`
}

type StorageCleanupResult struct {
	ID           string `json:"id"`
	RemovedBytes int64  `json:"removedBytes"`
	RemovedFiles int    `json:"removedFiles"`
	Error        string `json:"error,omitempty"`
}

type StorageCleanupResponse struct {
	Code    int                    `json:"code"`
	Results []StorageCleanupResult `json:"results"`
}

type StorageHistoryFilter struct {
	Target      string `json:"target"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	BeforeDate  string `json:"beforeDate"`
}

type StorageHistoryCleanupRequest struct {
	StorageHistoryFilter
	Snapshot string `json:"snapshot"`
}

type StorageHistoryPreview struct {
	Code         int    `json:"code"`
	Count        int    `json:"count"`
	Bytes        int64  `json:"bytes"`
	SkippedCount int    `json:"skippedCount"`
	Snapshot     string `json:"snapshot"`
}

type StorageHistoryCleanupResult struct {
	Code         int    `json:"code"`
	RemovedCount int    `json:"removedCount"`
	RemovedBytes int64  `json:"removedBytes"`
	SkippedCount int    `json:"skippedCount"`
	Error        string `json:"error,omitempty"`
}

// BeforeStorageDate compares server-calendar days. The cutoff is the selected
// date represented in UTC, so repeated or skipped local midnights do not
// change which calendar day the user selected.
func BeforeStorageDate(timestamp, cutoff time.Time) bool {
	year, month, day := timestamp.In(time.Local).Date()
	return time.Date(year, month, day, 0, 0, 0, 0, time.UTC).Before(cutoff)
}
