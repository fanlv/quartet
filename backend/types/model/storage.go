package model

type StorageItem struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	Name         string `json:"name,omitempty"`
	Path         string `json:"path,omitempty"`
	ResolvedPath string `json:"resolvedPath,omitempty"`
	Bytes        *int64 `json:"bytes"`
	CleanupBytes *int64 `json:"cleanupBytes,omitempty"`
	Missing      bool   `json:"missing,omitempty"`
	Error        string `json:"error,omitempty"`
}

type StorageOverview struct {
	Code  int           `json:"code"`
	Root  string        `json:"root"`
	Items []StorageItem `json:"items"`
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
