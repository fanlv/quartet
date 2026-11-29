package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/taskpush"
	"github.com/fanlv/quartet/backend/types/model"
)

var apnsErrorMappings = []httputil.ErrorMapping{
	{Err: taskpush.ErrInvalidKey, Status: http.StatusBadRequest},
	{Err: taskpush.ErrKeyNotFound, Status: http.StatusNotFound},
	{Err: taskpush.ErrKeyConflict, Status: http.StatusConflict},
	{Err: taskpush.ErrNoDevice, Status: http.StatusConflict},
	{Err: taskpush.ErrUnavailable, Status: http.StatusServiceUnavailable},
}

func (h *Handler) APNSSettings(_ context.Context, c *app.RequestContext) {
	h.applyAPNSChange(c, nil)
}

func (h *Handler) APNSUploadKey(_ context.Context, c *app.RequestContext) {
	const maxBody = 2*taskpush.MaxAPNSKeySize + 4096
	if c.Request.Header.ContentLength() > maxBody {
		c.JSON(http.StatusRequestEntityTooLarge, httputil.ErrResponse{Code: -1, Msg: "APNs key upload is too large"})
		return
	}
	var body []byte
	if c.Request.IsBodyStream() {
		var err error
		body, err = io.ReadAll(io.LimitReader(c.Request.BodyStream(), maxBody+1))
		if err != nil {
			httputil.BadRequest(c, fmt.Sprintf("read APNs key upload: %v", err))
			return
		}
	} else {
		body = c.Request.Body()
	}
	if len(body) > maxBody {
		c.JSON(http.StatusRequestEntityTooLarge, httputil.ErrResponse{Code: -1, Msg: "APNs key upload is too large"})
		return
	}
	var request struct {
		model.APNSKeyMetadata
		PrivateKey string `json:"privateKey"`
	}
	if err := json.Unmarshal(body, &request); err != nil {
		httputil.BadRequest(c, fmt.Sprintf("parse APNs key upload: %v", err))
		return
	}
	h.applyAPNSChange(c, func(service *taskpush.Service) error {
		return service.UploadKey(request.APNSKeyMetadata, []byte(request.PrivateKey))
	})
}

func (h *Handler) APNSEnableKey(_ context.Context, c *app.RequestContext) {
	h.applyAPNSChange(c, func(service *taskpush.Service) error { return service.EnableKey(c.Param("keyId")) })
}

func (h *Handler) APNSDisableKey(_ context.Context, c *app.RequestContext) {
	h.applyAPNSChange(c, func(service *taskpush.Service) error { return service.DisableKey(c.Param("keyId")) })
}

func (h *Handler) APNSDeleteKey(_ context.Context, c *app.RequestContext) {
	h.applyAPNSChange(c, func(service *taskpush.Service) error { return service.DeleteKey(c.Param("keyId")) })
}

func (h *Handler) applyAPNSChange(c *app.RequestContext, change func(*taskpush.Service) error) {
	c.Header("Cache-Control", "no-store")
	if h.taskPush == nil {
		httputil.MapError(c, taskpush.ErrUnavailable, apnsErrorMappings)
		return
	}
	if change != nil {
		if err := change(h.taskPush); err != nil {
			httputil.MapError(c, err, apnsErrorMappings)
			return
		}
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "status": h.taskPush.APNSSettings(h.authService.ListUsers())})
}

func (h *Handler) APNSTestKey(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	if h.taskPush == nil {
		httputil.MapError(c, taskpush.ErrUnavailable, apnsErrorMappings)
		return
	}
	principal, _ := CurrentPrincipal(c)
	result, err := h.taskPush.TestKey(ctx, c.Param("keyId"), principal.User.ID)
	if err != nil {
		httputil.MapError(c, err, apnsErrorMappings)
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "result": result})
}
