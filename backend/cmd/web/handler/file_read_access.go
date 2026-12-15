package handler

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/fileserver"
	"github.com/fanlv/quartet/backend/pkg/httputil"
)

func systemTempRoots() []string {
	if runtime.GOOS == "darwin" {
		return []string{"/tmp", "/private/tmp"}
	}
	if filepath.IsAbs("/tmp") {
		return []string{"/tmp"}
	}
	return nil
}

// fileReaderForPath grants the system temporary directory only to authenticated
// read endpoints. The ordinary allowlist also controls writes and public shares.
func fileReaderForPath(path string, allowSystemTemp bool) fileserver.FileReader {
	if allowSystemTemp {
		for _, root := range systemTempRoots() {
			relative, err := filepath.Rel(root, path)
			if err != nil || !filepath.IsLocal(relative) {
				continue
			}
			if isPrivateFilePath(path) || !hasPathPrefix(path, root) {
				return nil
			}
			return fileserver.NewRootFileReader(root)
		}
	}
	if isPathInAllowedRegion(path) {
		return fileserver.GetFileManager()
	}
	return nil
}

func filePathForbidden(c *app.RequestContext) {
	c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: "access denied: path is outside allowed directories"})
}

func reportFileReadError(ctx context.Context, c *app.RequestContext, op string, err error) {
	switch {
	case errors.Is(err, os.ErrNotExist):
		httputil.NotFound(c, err.Error())
	case errors.Is(err, os.ErrPermission):
		c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: err.Error()})
	case errors.Is(err, fileserver.ErrUnsupportedFileMode):
		httputil.BadRequest(c, err.Error())
	default:
		httputil.InternalErrorLog(ctx, c, op, err)
	}
}
