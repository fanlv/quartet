package handler

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/pkg/messaging/media"
	"github.com/fanlv/quartet/backend/services/agent/usage"
	"github.com/fanlv/quartet/backend/services/storage"
	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

// SetStorageTLSFiles records the certificate and key loaded by the listener.
// Called at startup, before the handler is registered.
func (h *Handler) SetStorageTLSFiles(cert, key string) {
	h.storageTLSFiles = []model.StorageItem{
		{ID: "tls-certificate", Path: cert},
		{ID: "tls-key", Path: key},
	}
}

func (h *Handler) StorageOverview(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	report, err := h.storage.Overview(ctx, h.storageDependencies())
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "StorageOverview", err)
		return
	}
	c.JSON(http.StatusOK, report)
}

func (h *Handler) StorageCleanup(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var req model.StorageCleanupRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	results, err := h.storage.Cleanup(ctx, req.IDs)
	if err != nil {
		httputil.MapError(c, err, []httputil.ErrorMapping{
			{Err: storage.ErrInvalidTarget, Status: http.StatusBadRequest},
			{Err: storage.ErrCleanupBusy, Status: http.StatusConflict},
		})
		return
	}
	for _, result := range results {
		if result.Error != "" {
			logger.Warnf(ctx, "[storage] cleanup %s: %s", result.ID, result.Error)
		}
	}
	c.JSON(http.StatusOK, model.StorageCleanupResponse{Results: results})
}

func (h *Handler) storageDependencies() []model.StorageItem {
	items := append([]model.StorageItem(nil), h.storageTLSFiles...)
	if h.taskPush != nil {
		key := h.taskPush.KeyFile()
		secrets, err := typepath.QuartetSecretsDir()
		if key != "" && (err != nil || !hasPathPrefix(key, secrets)) {
			items = append(items, model.StorageItem{ID: "push-key", Path: key})
		}
	}
	workspaces := h.workspaceService.List()
	for _, ws := range workspaces {
		if ws.Workdir != "" {
			items = append(items, model.StorageItem{ID: "workspace-" + ws.ID, Path: ws.Workdir, Name: ws.Title})
		}
	}

	codex, err := typepath.CodexHome(h.settingsService.GetACPEnvVars("codex"))
	addStoragePath(&items, "codex", "Codex", codex, err, false)

	einoEnv := h.settingsService.GetACPEnvVars("eino-cli")
	eino, configured := einoEnv["EINO_HOME"]
	if !configured {
		eino = os.Getenv("EINO_HOME")
	}
	if eino == "" {
		if home, err := os.UserHomeDir(); err == nil {
			eino = filepath.Join(home, ".eino")
		} else {
			eino = ".eino" // Matches eino-cli when HOME is unavailable.
		}
	}
	if filepath.IsAbs(eino) {
		addStoragePath(&items, "eino", "Eino", filepath.Join(eino, "sessions"), nil, !configured)
	} else {
		for _, ws := range workspaces {
			if ws.Workdir != "" {
				addStoragePath(&items, "eino-"+ws.ID, "Eino", filepath.Join(ws.Workdir, eino, "sessions"), nil, !configured)
			}
		}
	}
	for _, directory := range usage.LocalStorageDirectories() {
		addStoragePath(&items, "agent-"+directory.Path, directory.Agent, directory.Path, nil, true)
	}
	if h.skillsService != nil {
		for _, path := range h.skillsService.GlobalStorageDirectories() {
			addStoragePath(&items, "skills-"+path, "", path, nil, true)
		}
	}
	legacyMedia, err := media.LegacyCacheDir()
	addStoragePath(&items, "legacy-media", "", legacyMedia, err, true)
	return items
}

func addStoragePath(items *[]model.StorageItem, id, name, path string, err error, optional bool) {
	if err == nil && strings.TrimSpace(path) == "" {
		return
	}
	item := model.StorageItem{ID: id, Name: name, Path: path}
	if err != nil {
		item.Error = err.Error()
	} else if optional {
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			return
		}
	}
	*items = append(*items, item)
}
