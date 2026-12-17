package handler

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/sophia/backend/pkg/fileserver"
	fsmodel "github.com/fanlv/sophia/backend/pkg/fileserver/model"
	"github.com/fanlv/sophia/backend/pkg/httputil"
	"github.com/fanlv/sophia/backend/pkg/logger"
	"github.com/fanlv/sophia/backend/types/model"
)

func (h *Handler) FileShareCreate(_ context.Context, c *app.RequestContext) {
	var req struct {
		Path string `json:"path"`
	}
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request")
		return
	}
	req.Path = strings.TrimSpace(req.Path)
	if req.Path == "" {
		httputil.BadRequest(c, "path is required")
		return
	}
	if !filepath.IsAbs(req.Path) {
		httputil.BadRequest(c, "path must be absolute")
		return
	}
	req.Path = filepath.Clean(req.Path)
	if !isPathInAllowedRegion(req.Path) {
		c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: "access denied: path is outside allowed directories"})
		return
	}

	share, err := h.fileShareService.Create(model.FileShareTarget{Path: req.Path})
	if err != nil {
		c.JSON(http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "token": share.Token, "path": share.Path})
}

func (h *Handler) FileShareDelete(_ context.Context, c *app.RequestContext) {
	var req struct {
		Token string `json:"token"`
		Path  string `json:"path"`
	}
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request")
		return
	}

	token := strings.TrimSpace(req.Token)
	if token == "" {
		path := strings.TrimSpace(req.Path)
		if path == "" {
			httputil.BadRequest(c, "token or path is required")
			return
		}
		share, ok := h.fileShareService.GetByTarget(model.FileShareTarget{Path: path})
		if !ok {
			c.JSON(http.StatusOK, map[string]any{"code": 0, "ok": true})
			return
		}
		token = share.Token
	}
	if share, ok := h.fileShareService.Get(token); ok && share.PushMessage.ID != "" {
		httputil.NotFound(c, "file share not found")
		return
	}

	if err := h.fileShareService.Delete(token); err != nil {
		c.JSON(http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "ok": true})
}

func (h *Handler) FileShareGet(_ context.Context, c *app.RequestContext) {
	path := strings.TrimSpace(string(c.Query("path")))
	if path == "" {
		c.JSON(http.StatusOK, map[string]any{"code": 0, "shared": false})
		return
	}
	share, ok := h.fileShareService.GetByTarget(model.FileShareTarget{Path: path})
	if !ok {
		c.JSON(http.StatusOK, map[string]any{"code": 0, "shared": false})
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "shared": true, "token": share.Token})
}

func (h *Handler) fileShareForPreview(c *app.RequestContext) (*model.FileShare, bool) {
	c.Header("Cache-Control", "no-store")
	token := strings.TrimSpace(string(c.Query("fileShareToken")))
	if token == "" {
		c.JSON(http.StatusForbidden, map[string]string{"error": "fileShareToken is required"})
		return nil, false
	}

	share, ok := h.fileShareService.Get(token)
	if !ok {
		c.JSON(http.StatusForbidden, map[string]string{"error": "invalid file share token"})
	}
	return share, ok
}

func (h *Handler) FileShareResolve(_ context.Context, c *app.RequestContext) {
	share, ok := h.fileShareForPreview(c)
	if !ok {
		return
	}
	if share.PushMessage.ID != "" {
		c.JSON(http.StatusOK, map[string]bool{"readOnly": true})
		return
	}
	if !isPathInAllowedRegion(share.Path) {
		c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: "access denied: path is outside allowed directories"})
		return
	}
	c.JSON(http.StatusOK, map[string]string{"path": share.Path})
}

func (h *Handler) PublicReadFile(ctx context.Context, c *app.RequestContext) {
	share, ok := h.fileShareForPreview(c)
	if !ok {
		return
	}
	if share.PushMessage.ID != "" {
		file, name, size := h.openSharedPushMessage(ctx, c, share.PushMessage)
		if file == nil {
			return
		}
		defer file.Close()
		writePublicFilePreview(c, name, size, func() (io.ReadCloser, error) {
			return io.NopCloser(file), nil
		})
		return
	}
	h.publicReadFileContent(c, share.Path)
}

func (h *Handler) PublicServeSharedFile(ctx context.Context, c *app.RequestContext) {
	share, ok := h.fileShareForPreview(c)
	if !ok {
		return
	}

	asset := strings.TrimSpace(string(c.Query("asset")))
	if asset == "" {
		asset = strings.TrimSpace(string(c.Query("path")))
	}
	c.Header("Referrer-Policy", "no-referrer")
	if share.PushMessage.ID != "" {
		if asset != "" {
			c.JSON(http.StatusForbidden, map[string]string{"error": "this share only contains the push message body"})
			return
		}
		file, name, size := h.openSharedPushMessage(ctx, c, share.PushMessage)
		if file == nil {
			return
		}
		if size > maxServeFileSize {
			file.Close()
			httputil.BadRequest(c, "file too large")
			return
		}
		streamPreviewFile(c, name, file, size, false)
		return
	}
	filePath := share.Path
	if asset != "" {
		sharedDir := filepath.Dir(share.Path)
		filePath = filepath.Clean(asset)
		if !filepath.IsAbs(filePath) {
			filePath = filepath.Join(sharedDir, filePath)
		}
		if filePath != share.Path {
			relative, err := filepath.Rel(sharedDir, filePath)
			if err != nil || !filepath.IsLocal(relative) || !hasPathPrefix(filePath, sharedDir) {
				c.JSON(http.StatusForbidden, map[string]string{"error": "access denied: path is outside shared directory"})
				return
			}
		}
	}

	h.serveFile(ctx, c, filePath, true)
}

func (h *Handler) openSharedPushMessage(ctx context.Context, c *app.RequestContext, target model.PushMessageShareTarget) (*os.File, string, int64) {
	file, title, err := h.taskPush.OpenSharedMessage(target)
	if errors.Is(err, os.ErrNotExist) {
		httputil.NotFound(c, "push message not found")
		return nil, "", 0
	}
	if err == nil {
		info, statErr := file.Stat()
		if statErr == nil {
			ext := filepath.Ext(strings.ToLower(title))
			if ext != ".md" && ext != ".markdown" {
				title += ".md"
			}
			return file, title, info.Size()
		}
		file.Close()
		err = statErr
	}
	logger.Errorf(ctx, "[open shared push message] %v", err)
	httputil.InternalError(c, "could not read shared push message")
	return nil, "", 0
}

func (h *Handler) publicReadFileContent(c *app.RequestContext, filePath string) {
	if isPrivateFilePath(filePath) {
		c.JSON(http.StatusForbidden, map[string]string{"error": "access denied: path is outside allowed directories"})
		return
	}
	sb := fileserver.GetFileManager()
	stat, err := sb.FileStat(&fsmodel.FileStatRequest{Path: filePath})
	if err != nil {
		c.JSON(http.StatusInternalServerError, map[string]string{"error": "stat failed"})
		return
	}
	if !stat.Exists {
		c.JSON(http.StatusNotFound, map[string]string{"error": "file not found"})
		return
	}
	if stat.IsDir {
		c.JSON(http.StatusBadRequest, map[string]string{"error": "path is a directory"})
		return
	}
	writePublicFilePreview(c, filepath.Base(filePath), stat.Size, func() (io.ReadCloser, error) {
		return sb.FileDownload(filePath)
	})
}

func writePublicFilePreview(c *app.RequestContext, name string, size int64, open func() (io.ReadCloser, error)) {
	response := map[string]any{"code": 0, "name": name, "size": size}
	readLimit := previewReadFileSizeLimit(name)
	if size > readLimit {
		response["content"] = fmt.Sprintf("[File too large to display inline: %d bytes, max %d.]", size, readLimit)
		response["truncated"] = true
		response["tooLarge"] = true
		c.JSON(http.StatusOK, response)
		return
	}

	reader, err := open()
	if err != nil {
		c.JSON(http.StatusInternalServerError, map[string]string{"error": "read failed"})
		return
	}
	defer reader.Close()

	data, err := io.ReadAll(io.LimitReader(reader, readLimit+1))
	if err != nil {
		c.JSON(http.StatusInternalServerError, map[string]string{"error": "read failed"})
		return
	}
	if int64(len(data)) > readLimit {
		response["content"] = fmt.Sprintf("[File too large to display inline: >%d bytes.]", readLimit)
		response["truncated"] = true
		response["tooLarge"] = true
		c.JSON(http.StatusOK, response)
		return
	}

	n := len(data)
	sample := data[:min(n, binaryDetectSampleSize)]
	sampleOrigLen := len(sample)
	for len(sample) > 0 && !utf8.Valid(sample) {
		sample = sample[:len(sample)-1]
	}
	if (sampleOrigLen > 0 && len(sample) == 0) || !utf8.Valid(sample) || strings.ContainsRune(string(sample), 0) {
		response["content"] = "[Binary file — cannot display]"
		response["binary"] = true
		c.JSON(http.StatusOK, response)
		return
	}

	response["content"] = string(data)
	response["truncated"] = false
	c.JSON(http.StatusOK, response)
}
