package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/sophia/backend/pkg/httputil"
	"github.com/fanlv/sophia/backend/services/taskpush"
	"github.com/fanlv/sophia/backend/types/model"
	"github.com/google/uuid"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	markdownhtml "github.com/yuin/goldmark/renderer/html"
	"github.com/yuin/goldmark/text"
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
	page, err := h.taskPush.ListMessages(ctx, principal.User.ID, c.Query("cursor"), c.Query("unreadOnly") == "true")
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
		if err := renderPushMessage(&message); err != nil {
			writePushMessageError(ctx, c, err)
			return
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, message)
}

func (h *Handler) PushMessageShare(ctx context.Context, c *app.RequestContext) {
	id, err := uuid.Parse(c.Param("messageId"))
	if err != nil || id == uuid.Nil {
		httputil.BadRequest(c, "invalid push message ID")
		return
	}
	createdAt, err := strconv.ParseInt(c.Query("createdAt"), 10, 64)
	if err != nil || createdAt <= 0 {
		httputil.BadRequest(c, "createdAt must be a positive millisecond timestamp")
		return
	}
	principal, _ := CurrentPrincipal(c)
	message := model.PushMessageShareTarget{UserID: principal.User.ID, ID: id.String(), CreatedAt: createdAt}
	body, _, err := h.taskPush.OpenSharedMessage(message)
	if err != nil {
		writePushMessageError(ctx, c, err)
		return
	}
	body.Close()

	c.Header("Cache-Control", "no-store")
	target := model.FileShareTarget{PushMessage: message}
	response := struct {
		Code  int    `json:"code"`
		Token string `json:"token,omitempty"`
	}{}
	switch string(c.Method()) {
	case http.MethodGet:
		if share, ok := h.fileShareService.GetByTarget(target); ok {
			response.Token = share.Token
		}
	case http.MethodPost:
		share, err := h.fileShareService.Create(target)
		if err != nil {
			httputil.InternalErrorLog(ctx, c, "share push message", err)
			return
		}
		response.Token = share.Token
	case http.MethodDelete:
		if share, ok := h.fileShareService.GetByTarget(target); ok {
			if err := h.fileShareService.Delete(share.Token); err != nil {
				httputil.InternalErrorLog(ctx, c, "unshare push message", err)
				return
			}
		}
	}
	c.JSON(http.StatusOK, response)
}

func (h *Handler) PushMessageMarkRead(ctx context.Context, c *app.RequestContext) {
	id, err := uuid.Parse(c.Param("messageId"))
	if err != nil || id == uuid.Nil {
		httputil.BadRequest(c, "invalid push message ID")
		return
	}
	var req model.PushMessageReadRequest
	if err := json.Unmarshal(c.Request.Body(), &req); err != nil {
		httputil.BadRequest(c, "invalid push message read receipt: "+err.Error())
		return
	}
	principal, _ := CurrentPrincipal(c)
	readAt, err := h.taskPush.MarkMessageRead(principal.User.ID, id.String(), req)
	if errors.Is(err, os.ErrNotExist) {
		c.JSON(http.StatusGone, httputil.ErrResponse{Code: -1, Msg: "this push message is no longer in the archive"})
		return
	}
	if err != nil {
		writePushMessageError(ctx, c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, model.PushMessageReadResponse{ReadAt: readAt})
}

func renderPushMessage(message *model.PushMessage) error {
	source := []byte(message.Content)
	tree := pushMessageMarkdown.Parser().Parse(text.NewReader(source))
	err := ast.Walk(tree, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if heading, ok := node.(*ast.Heading); entering && ok {
			if label := strings.TrimSpace(string(heading.Text(source))); label != "" {
				id := fmt.Sprintf("section-%d", len(message.Outline)+1)
				heading.SetAttributeString("id", []byte(id))
				message.Outline = append(message.Outline, model.PushMessageHeading{ID: id, Title: label, Level: heading.Level})
			}
		}
		return ast.WalkContinue, nil
	})
	if err != nil {
		return err
	}
	var document bytes.Buffer
	if err := pushMessageMarkdown.Renderer().Render(&document, source, tree); err != nil {
		return err
	}
	message.Content = document.String()
	return nil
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
