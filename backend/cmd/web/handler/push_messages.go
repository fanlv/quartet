package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/taskpush"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	markdownhtml "github.com/yuin/goldmark/renderer/html"
)

var pushMessageMarkdown = goldmark.New(
	goldmark.WithExtensions(extension.GFM),
	goldmark.WithRendererOptions(markdownhtml.WithHardWraps()),
)

func (h *Handler) PushMessageSend(ctx context.Context, c *app.RequestContext) {
	var source io.Reader
	if c.Request.IsBodyStream() {
		source = c.RequestBodyStream()
	} else {
		source = bytes.NewReader(c.Request.Body())
	}
	var req model.PushMessageSendRequest
	decoder := json.NewDecoder(source)
	if err := decoder.Decode(&req); err != nil {
		httputil.BadRequest(c, "invalid push message: "+err.Error())
		return
	}
	var trailing json.RawMessage
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			err = errors.New("unexpected second JSON value")
		}
		httputil.BadRequest(c, "invalid push message: "+err.Error())
		return
	}
	principal, _ := CurrentPrincipal(c)
	result, err := h.taskPush.SendMessage(principal.User.ID, req)
	if err != nil {
		writePushMessageError(ctx, c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, result)
}

func (h *Handler) PushMessageList(ctx context.Context, c *app.RequestContext) {
	principal, _ := CurrentPrincipal(c)
	page, err := h.taskPush.ListMessages(principal.User.ID, c.Query("cursor"))
	if err != nil {
		writePushMessageError(ctx, c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, page)
}

func (h *Handler) PushMessageGet(ctx context.Context, c *app.RequestContext) {
	id, err := uuid.Parse(c.Param("messageId"))
	if err != nil || id == uuid.Nil {
		httputil.BadRequest(c, "invalid push message ID")
		return
	}
	principal, _ := CurrentPrincipal(c)
	message, err := h.taskPush.GetMessage(principal.User.ID, id.String())
	if err != nil {
		writePushMessageError(ctx, c, err)
		return
	}
	if c.Query("format") == "html" {
		var document bytes.Buffer
		if err := pushMessageMarkdown.Convert([]byte(message.Content), &document); err != nil {
			writePushMessageError(ctx, c, err)
			return
		}
		message.Content = document.String()
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, message)
}

func writePushMessageError(ctx context.Context, c *app.RequestContext, err error) {
	switch {
	case errors.Is(err, taskpush.ErrInvalidMessage):
		httputil.BadRequest(c, err.Error())
	case errors.Is(err, taskpush.ErrMessageConflict):
		c.JSON(http.StatusConflict, httputil.ErrResponse{Code: -1, Msg: err.Error()})
	case errors.Is(err, os.ErrNotExist):
		httputil.NotFound(c, "push message not found")
	case errors.Is(err, taskpush.ErrUnavailable):
		c.JSON(http.StatusServiceUnavailable, httputil.ErrResponse{Code: -1, Msg: err.Error()})
	default:
		httputil.InternalErrorLog(ctx, c, "push message", err)
	}
}
