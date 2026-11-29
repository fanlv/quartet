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
	"github.com/fanlv/quartet/backend/services/auth"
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

func (h *Handler) StartStorageInventory(ctx context.Context) error {
	return h.storage.StartInventory(ctx, func() []model.StorageItem {
		return h.storageDependencies(h.workspaceService.List())
	})
}

func (h *Handler) StorageOverview(_ context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, h.storageReport())
}

func (h *Handler) StorageRefresh(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	if err := h.storage.RefreshInventory(); err != nil {
		httputil.MapError(c, err, []httputil.ErrorMapping{
			{Err: storage.ErrInventoryUnavailable, Status: http.StatusServiceUnavailable},
		})
		return
	}
	c.JSON(http.StatusAccepted, h.storageReport())
}

func (h *Handler) storageReport() model.StorageOverview {
	report := h.storage.Inventory()
	workspaces := h.workspaceService.List()
	report.Workspaces = make([]model.StorageCleanupWorkspace, 0, len(workspaces))
	for _, ws := range workspaces {
		report.Workspaces = append(report.Workspaces, model.StorageCleanupWorkspace{ID: ws.ID, Title: ws.Title})
	}
	return report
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
	h.storage.InventoryChanged()
	c.JSON(http.StatusOK, model.StorageCleanupResponse{Results: results})
}

func (h *Handler) StorageHistoryPreview(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var filter model.StorageHistoryFilter
	if err := c.BindJSON(&filter); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if !h.authorizeStorageHistory(c, filter) {
		return
	}
	preview, err := h.storage.PreviewHistory(ctx, filter, h.jobService, h.taskPush)
	if err != nil {
		httputil.MapError(c, err, storageHistoryErrors)
		return
	}
	c.JSON(http.StatusOK, preview)
}

func (h *Handler) StorageHistoryCleanup(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var request model.StorageHistoryCleanupRequest
	if err := c.BindJSON(&request); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if !h.authorizeStorageHistory(c, request.StorageHistoryFilter) {
		return
	}
	result, err := h.storage.CleanupHistory(ctx, request, h.jobService, h.taskPush, h.deleteMarkedJob)
	if err != nil {
		httputil.MapError(c, err, storageHistoryErrors)
		return
	}
	principal, _ := CurrentPrincipal(c)
	logger.Infof(ctx, "[storage] history cleanup target=%s workspace=%q before=%s actor=%s removed=%d bytes=%d skipped=%d",
		request.Target, request.WorkspaceID, request.BeforeDate, principal.User.ID,
		result.RemovedCount, result.RemovedBytes, result.SkippedCount)
	if result.Error != "" {
		logger.Warnf(ctx, "[storage] history cleanup %s: %s", request.Target, result.Error)
	}
	h.storage.InventoryChanged()
	c.JSON(http.StatusOK, result)
}

var storageHistoryErrors = []httputil.ErrorMapping{
	{Err: storage.ErrInvalidHistoryFilter, Status: http.StatusBadRequest},
	{Err: storage.ErrHistoryChanged, Status: http.StatusConflict},
	{Err: storage.ErrCleanupBusy, Status: http.StatusConflict},
}

func (h *Handler) authorizeStorageHistory(c *app.RequestContext, filter model.StorageHistoryFilter) bool {
	var permission auth.Permission
	switch filter.Target {
	case storage.TasksID:
		permission = auth.PermissionJobManage
	case storage.UploadsID:
		permission = auth.PermissionFileWrite
	case storage.PushMessagesID:
		permission = auth.PermissionSystemManage
	default:
		httputil.BadRequest(c, "unknown history cleanup target: "+filter.Target)
		return false
	}
	principal, _ := CurrentPrincipal(c)
	if !h.authService.HasPermission(principal, permission) {
		c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: "permission required: " + string(permission)})
		return false
	}
	if filter.Target == storage.TasksID && filter.WorkspaceID != "" {
		if _, ok := h.workspaceService.Get(filter.WorkspaceID); !ok {
			httputil.NotFound(c, "workspace not found: "+filter.WorkspaceID)
			return false
		}
	}
	return true
}

func (h *Handler) storageDependencies(workspaces []*model.Workspace) []model.StorageItem {
	items := append([]model.StorageItem(nil), h.storageTLSFiles...)
	if h.taskPush != nil {
		key := h.taskPush.KeyFile()
		secrets, err := typepath.QuartetSecretsDir()
		if key != "" && (err != nil || !hasPathPrefix(key, secrets)) {
			items = append(items, model.StorageItem{ID: "push-key", Path: key})
		}
	}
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
