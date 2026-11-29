package handler

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/taskpush"
	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
	"github.com/google/uuid"
)

var taskPushKeyPaths atomic.Pointer[[]string]

func (h *Handler) taskPushContext(ctx context.Context, c *app.RequestContext) context.Context {
	if h.taskPush != nil {
		if principal, ok := CurrentPrincipal(c); ok {
			return model.WithTaskPushActor(ctx, principal.User.ID)
		}
	}
	return ctx
}

func setTaskPushKeyPaths(paths []string) { taskPushKeyPaths.Store(&paths) }

func isTaskPushPrivatePath(file string) bool {
	if root, err := typepath.QuartetSecretsDir(); err == nil && hasPathPrefix(file, root) {
		return true
	}
	if root, err := typepath.TaskPushStateDir(); err == nil && hasPathPrefix(file, root) {
		return true
	}
	if config, err := typepath.TaskPushConfigFile(); err == nil && hasPathPrefix(file, config) {
		return true
	}
	// Uploaded keys are inside QuartetSecretsDir. Retain the startup list to
	// protect custom absolute paths even after a key is deactivated.
	if paths := taskPushKeyPaths.Load(); paths != nil {
		for _, path := range *paths {
			if hasPathPrefix(file, path) {
				return true
			}
		}
	}
	return false
}

func pushInstallationID(c *app.RequestContext) (string, bool) {
	id, err := uuid.Parse(c.Param("installationId"))
	if err != nil || id == uuid.Nil {
		httputil.BadRequest(c, "invalid push installation ID")
		return "", false
	}
	return id.String(), true
}

func (h *Handler) TaskPushStatus(_ context.Context, c *app.RequestContext) {
	id, ok := pushInstallationID(c)
	if !ok {
		return
	}
	principal, _ := CurrentPrincipal(c)
	c.JSON(http.StatusOK, h.taskPush.Status(id, principal))
}

func (h *Handler) TaskPushRegister(ctx context.Context, c *app.RequestContext) {
	id, ok := pushInstallationID(c)
	if !ok {
		return
	}
	var req model.PushRegistrationRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid push registration: "+err.Error())
		return
	}
	principal, _ := CurrentPrincipal(c)
	status, err := h.taskPush.Register(id, principal, req)
	switch {
	case errors.Is(err, taskpush.ErrInvalid):
		httputil.BadRequest(c, err.Error())
	case errors.Is(err, taskpush.ErrUnavailable):
		c.JSON(http.StatusServiceUnavailable, httputil.ErrResponse{Code: -1, Msg: err.Error()})
	case err != nil:
		httputil.InternalErrorLog(ctx, c, "register APNs device", err)
	default:
		c.JSON(http.StatusOK, status)
	}
}

func (h *Handler) TaskPushRevoke(ctx context.Context, c *app.RequestContext) {
	id, ok := pushInstallationID(c)
	if !ok {
		return
	}
	principal, _ := CurrentPrincipal(c)
	if err := h.taskPush.Revoke(id, principal.User.ID); err != nil {
		httputil.InternalErrorLog(ctx, c, "revoke APNs device", err)
		return
	}
	c.JSON(http.StatusOK, map[string]int{"code": 0})
}

func (h *Handler) TaskPushRevokeWithToken(ctx context.Context, c *app.RequestContext) {
	var req struct {
		Token string `json:"token"`
	}
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid push revocation: "+err.Error())
		return
	}
	if err := h.taskPush.RevokeWithToken(req.Token); err != nil {
		if errors.Is(err, taskpush.ErrInvalid) {
			httputil.BadRequest(c, err.Error())
			return
		}
		httputil.InternalErrorLog(ctx, c, "revoke APNs device", err)
		return
	}
	c.JSON(http.StatusOK, map[string]int{"code": 0})
}
