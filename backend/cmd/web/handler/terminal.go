package handler

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"path/filepath"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/common/adaptor"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/auth"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/gorilla/websocket"
)

func (h *Handler) TerminalPrepare(_ context.Context, c *app.RequestContext) {
	var req model.TerminalPrepareRequest
	if err := c.BindAndValidate(&req); err != nil {
		httputil.BadRequest(c, fmt.Sprintf("invalid terminal request: %v", err))
		return
	}
	if !req.TerminalSize.Valid() {
		httputil.BadRequest(c, "terminal size must be between 2 and 512 columns and between 1 and 256 rows")
		return
	}
	dir, err := h.terminalWorkdir(req)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	principal, _ := CurrentPrincipal(c)
	session := sha256.Sum256(c.Cookie(auth.CookieName))
	id, err := h.terminalService.Prepare(principal.User.ID, session, dir, req.TerminalSize)
	if err != nil {
		c.JSON(http.StatusTooManyRequests, httputil.ErrResponse{Code: -1, Msg: err.Error()})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, model.TerminalPrepareResponse{ID: id, Workdir: dir})
}

func (h *Handler) terminalWorkdir(req model.TerminalPrepareRequest) (string, error) {
	var dir, workspaceRoot string
	switch {
	case req.JobID != "" && req.WorkspaceID == "" && req.Workdir == "":
		job, ok := h.jobService.Get(req.JobID)
		if !ok || job.Deleted {
			return "", fmt.Errorf("job %q not found", req.JobID)
		}
		dir = job.Workdir
		if dir == "" {
			ws, ok := h.workspaceService.Get(job.WorkspaceID)
			if !ok {
				return "", fmt.Errorf("job %q has no working directory", job.ID)
			}
			dir = ws.Workdir
		}
	case req.JobID == "" && req.WorkspaceID != "":
		ws, ok := h.workspaceService.Get(req.WorkspaceID)
		if !ok {
			return "", fmt.Errorf("workspace %q not found", req.WorkspaceID)
		}
		workspaceRoot = ws.Workdir
		dir = req.Workdir
		if dir == "" {
			dir = workspaceRoot
		}
	default:
		return "", fmt.Errorf("specify a jobId or a workspaceId with an optional workdir")
	}
	if !filepath.IsAbs(dir) {
		return "", fmt.Errorf("terminal working directory must be absolute: %q", dir)
	}
	if err := validateWorkdir(dir); err != nil {
		return "", err
	}
	if req.Workdir != "" {
		if !filepath.IsAbs(workspaceRoot) {
			return "", fmt.Errorf("workspace working directory must be absolute: %q", workspaceRoot)
		}
		if err := ensureWorkdirWithinWorkspace(dir, workspaceRoot); err != nil {
			return "", err
		}
	}
	return resolveForContainment(dir)
}

func (h *Handler) TerminalConnect(ctx context.Context, c *app.RequestContext) {
	// The Hertz HTTP adaptor hijacks a connection. An HTTP/2 connection can
	// carry other requests and must never be hijacked for this endpoint.
	if isHTTP2(c) {
		c.JSON(http.StatusUpgradeRequired, httputil.ErrResponse{Code: -1, Msg: "terminal WebSocket requires an HTTP/1.1 upgrade"})
		return
	}
	id := c.Param("terminalId")
	cookie := string(c.Cookie(auth.CookieName))
	session := sha256.Sum256([]byte(cookie))
	authorize := func() error {
		principal, err := h.authService.Authenticate(cookie)
		if err != nil {
			return err
		}
		if principal.User.MustChangePassword || !h.authService.HasPermission(principal, auth.PermissionTerminalOpen) {
			return fmt.Errorf("permission denied: %s is required", auth.PermissionTerminalOpen)
		}
		return nil
	}
	adaptor.HertzHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The upgrader checks the browser's Origin against Host. The ticket
		// was issued by a CSRF-protected POST and belongs to this login.
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			logger.Debugf(ctx, "[terminal] upgrade failed: %v", err)
			return
		}
		h.terminalService.Serve(h.rootCtx, conn, id, session, authorize)
	}))(ctx, c)
}
