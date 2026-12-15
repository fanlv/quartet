// Package fileserver provides local file and JSONL storage for Quartet.
package fileserver

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	fsmodel "github.com/fanlv/quartet/backend/pkg/fileserver/model"
)

// FileReader provides file metadata, listings, and content for previews and downloads.
type FileReader interface {
	FileList(req *fsmodel.FileListRequest) (*fsmodel.FileListResult, error)
	FileStat(req *fsmodel.FileStatRequest) (*fsmodel.FileStatResult, error)
	FileDownload(filePath string) (*os.File, error)
}

// FileManager provides the file operations used by repositories and handlers.
type FileManager interface {
	FileReader
	FileRead(req *fsmodel.FileReadRequest) (*fsmodel.FileReadResult, error)
	FileWrite(req *fsmodel.FileWriteRequest) error
	FileDelete(req *fsmodel.FileDeleteRequest) error
	FileMove(req *fsmodel.FileMoveRequest) error
	MkDir(req *fsmodel.MkDirRequest) error
	FileExists(path string) (*fsmodel.FileExistsResult, error)
	FileUpload(filename string, reader io.Reader, destPath string) (*fsmodel.FileUploadResult, error)
	FileEvalSymlinks(req *fsmodel.FileEvalSymlinksRequest) (*fsmodel.FileEvalSymlinksResult, error)
	FileAppend(req *fsmodel.FileAppendRequest) error
	TempDir() (*fsmodel.TempDirResult, error)
	UserHomeDir() (*fsmodel.UserHomeDirResult, error)
}

// Storage is the full repo-facing storage surface: files + JSONL. Most
// repositories depend on Storage; a handful only need FileManager.
type Storage interface {
	FileManager
	JSONLCountLines(req *fsmodel.JSONLCountRequest) (*fsmodel.JSONLCountResult, error)
	JSONLReadLines(req *fsmodel.JSONLReadRequest) (*fsmodel.JSONLReadResult, error)
	JSONLReadTail(req *fsmodel.JSONLTailRequest) (*fsmodel.JSONLTailResult, error)
	JSONLAppendLine(req *fsmodel.JSONLAppendRequest) error
}

type localStorage struct{}

const UploadTempPrefix = ".upload-"

var uploadCommitMu sync.Mutex

// WithUploadCommitLock keeps a final upload rename from racing a cleanup
// check and unlink of the previously committed file. Upload streaming runs
// outside the lock.
func WithUploadCommitLock(action func() error) error {
	uploadCommitMu.Lock()
	defer uploadCommitMu.Unlock()
	return action()
}

// GetStorage returns the local file and JSONL storage implementation.
func GetStorage() Storage {
	return localStorage{}
}

// GetFileManager narrows local storage to its file operations.
func GetFileManager() FileManager {
	return GetStorage()
}

func NewLocal() Storage {
	return GetStorage()
}

// UserHomeDir returns the current user's home directory via the local client.
func UserHomeDir() (string, error) {
	r, err := GetFileManager().UserHomeDir()
	if err != nil {
		return "", err
	}
	return r.Path, nil
}

// TempDir returns the default system temp directory via the local client.
func TempDir() (string, error) {
	r, err := GetFileManager().TempDir()
	if err != nil {
		return "", err
	}
	return r.Path, nil
}

func (localStorage) FileRead(req *fsmodel.FileReadRequest) (*fsmodel.FileReadResult, error) {
	path, err := cleanPath(req.File)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("failed to read file: %w", err)
	}
	if req.Base64 {
		return &fsmodel.FileReadResult{Content: base64.StdEncoding.EncodeToString(data)}, nil
	}
	return &fsmodel.FileReadResult{Content: string(data)}, nil
}

func (localStorage) FileWrite(req *fsmodel.FileWriteRequest) error {
	path, err := cleanPath(req.File)
	if err != nil {
		return err
	}
	var data []byte
	if req.Base64 {
		data, err = base64.StdEncoding.DecodeString(req.Content)
		if err != nil {
			return fmt.Errorf("invalid base64 content: %w", err)
		}
	} else {
		data = []byte(req.Content)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("failed to create directory: %w", err)
	}

	mode := os.FileMode(req.Mode)
	if mode == 0 {
		mode = 0o644
		if req.Atomic {
			if info, err := os.Stat(path); err == nil {
				mode = info.Mode().Perm()
			}
		}
	}
	if req.Atomic {
		return atomicWriteFile(path, data, mode)
	}
	return os.WriteFile(path, data, mode)
}

func atomicWriteFile(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	file, err := os.CreateTemp(dir, ".atomic-*")
	if err != nil {
		return err
	}
	defer func() {
		_ = file.Close()
		_ = os.Remove(file.Name())
	}()
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Chmod(mode); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return err
	}
	if parent, err := os.Open(dir); err == nil {
		_ = parent.Sync()
		_ = parent.Close()
	}
	return nil
}

func (localStorage) FileList(req *fsmodel.FileListRequest) (*fsmodel.FileListResult, error) {
	path, err := cleanPath(req.Path)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, fmt.Errorf("failed to list directory: %w", err)
	}
	return fileListResult(req.Path, entries), nil
}

func fileListResult(path string, entries []os.DirEntry) *fsmodel.FileListResult {
	files := make([]fsmodel.FileInfo, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		files = append(files, fsmodel.FileInfo{
			Name:        entry.Name(),
			Path:        filepath.Join(path, entry.Name()),
			Size:        info.Size(),
			IsDir:       entry.IsDir(),
			Mode:        info.Mode().String(),
			ModTimeUnix: info.ModTime().Unix(),
		})
	}
	return &fsmodel.FileListResult{Files: files}
}

func (localStorage) FileDelete(req *fsmodel.FileDeleteRequest) error {
	path, err := cleanPath(req.Path)
	if err != nil {
		return err
	}
	return os.RemoveAll(path)
}

func (localStorage) FileMove(req *fsmodel.FileMoveRequest) error {
	src, err := cleanPath(req.Source)
	if err != nil {
		return err
	}
	dst, err := cleanPath(req.Destination)
	if err != nil {
		return err
	}
	return os.Rename(src, dst)
}

func (localStorage) MkDir(req *fsmodel.MkDirRequest) error {
	path, err := cleanPath(req.Path)
	if err != nil {
		return err
	}
	return os.MkdirAll(path, 0o755)
}

func (s localStorage) FileExists(path string) (*fsmodel.FileExistsResult, error) {
	stat, err := s.FileStat(&fsmodel.FileStatRequest{Path: path})
	return &fsmodel.FileExistsResult{Exists: err == nil && stat.Exists}, nil
}

// FileUpload streams into the destination directory and publishes the file
// with a rename once the body has been copied successfully.
func (localStorage) FileUpload(filename string, reader io.Reader, destPath string) (*fsmodel.FileUploadResult, error) {
	if strings.HasSuffix(destPath, "/") {
		// filepath.Join alone does NOT guarantee the result stays
		// inside destPath — a filename containing "../" would resolve
		// outside. Strip the filename down to its basename before
		// joining so an attacker who controls the multipart filename
		// can't escape the target directory.
		safeName := filepath.Base(filepath.Clean(filename))
		if safeName == "" || safeName == "." || safeName == ".." || safeName == string(filepath.Separator) {
			return nil, fmt.Errorf("invalid upload filename: %q", filename)
		}
		destPath = filepath.Join(destPath, safeName)
	} else {
		// Caller-supplied full destination. Refuse obvious traversal so
		// a bug or a forwarded raw user input can't drop a file into
		// an arbitrary directory. A canonical path survives Clean
		// unchanged; anything else is suspect.
		cleaned := filepath.Clean(destPath)
		if cleaned != destPath || strings.Contains(cleaned, "..") {
			return nil, fmt.Errorf("invalid upload destination: %q", destPath)
		}
	}
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir upload dir: %w", err)
	}
	// Write to a temp file then rename to avoid leaving partially-written
	// files behind if the request aborts.
	tmp, err := os.CreateTemp(dir, UploadTempPrefix+"*")
	if err != nil {
		return nil, fmt.Errorf("create temp upload file: %w", err)
	}
	tmpName := tmp.Name()
	size, copyErr := io.Copy(tmp, reader)
	closeErr := tmp.Close()
	if copyErr != nil {
		_ = os.Remove(tmpName)
		return nil, fmt.Errorf("write upload content: %w", copyErr)
	}
	if closeErr != nil {
		_ = os.Remove(tmpName)
		return nil, fmt.Errorf("close upload file: %w", closeErr)
	}
	if err := WithUploadCommitLock(func() error { return os.Rename(tmpName, destPath) }); err != nil {
		_ = os.Remove(tmpName)
		return nil, fmt.Errorf("finalize upload: %w", err)
	}
	return &fsmodel.FileUploadResult{File: destPath, Size: size}, nil
}

func (localStorage) FileDownload(filePath string) (*os.File, error) {
	file, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if info.IsDir() {
		_ = file.Close()
		return nil, fmt.Errorf("path is a directory, not a file")
	}
	return file, nil
}

func (localStorage) FileEvalSymlinks(req *fsmodel.FileEvalSymlinksRequest) (*fsmodel.FileEvalSymlinksResult, error) {
	path, err := cleanPath(req.Path)
	if err != nil {
		return nil, err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	return &fsmodel.FileEvalSymlinksResult{ResolvedPath: resolved}, nil
}

func (localStorage) FileAppend(req *fsmodel.FileAppendRequest) error {
	path, err := cleanPath(req.File)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	_, writeErr := file.WriteString(req.Content)
	return errors.Join(writeErr, file.Close())
}

func (localStorage) FileStat(req *fsmodel.FileStatRequest) (*fsmodel.FileStatResult, error) {
	path, err := cleanPath(req.Path)
	if err != nil {
		return nil, err
	}
	return fileStatResult(os.Stat(path))
}

func fileStatResult(info os.FileInfo, err error) (*fsmodel.FileStatResult, error) {
	if errors.Is(err, os.ErrNotExist) {
		return &fsmodel.FileStatResult{}, nil
	}
	if err != nil {
		return nil, err
	}
	return &fsmodel.FileStatResult{
		Exists:      true,
		IsDir:       info.IsDir(),
		Size:        info.Size(),
		Mode:        info.Mode().String(),
		ModTimeUnix: info.ModTime().Unix(),
	}, nil
}

func (localStorage) TempDir() (*fsmodel.TempDirResult, error) {
	return &fsmodel.TempDirResult{Path: os.TempDir()}, nil
}

func (localStorage) UserHomeDir() (*fsmodel.UserHomeDirResult, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return &fsmodel.UserHomeDirResult{Path: home}, nil
}

func cleanPath(path string) (string, error) {
	if path == "" {
		return "", fmt.Errorf("invalid path: path cannot be empty")
	}
	return filepath.Clean(path), nil
}

const jsonlReadBufferSize = 64 * 1024

func (localStorage) JSONLCountLines(req *fsmodel.JSONLCountRequest) (*fsmodel.JSONLCountResult, error) {
	f, err := os.Open(req.File)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, jsonlReadBufferSize)
	result := &fsmodel.JSONLCountResult{}
	for {
		found, err := discardJSONLLine(reader)
		if found {
			result.Lines++
		}
		if err == io.EOF {
			return result, nil
		}
		if err != nil {
			return nil, err
		}
	}
}

func (localStorage) JSONLReadLines(req *fsmodel.JSONLReadRequest) (*fsmodel.JSONLReadResult, error) {
	f, err := os.Open(req.File)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, jsonlReadBufferSize)
	result := &fsmodel.JSONLReadResult{}
	for i := 0; i < req.StartLine; i++ {
		_, err := discardJSONLLine(reader)
		if err == io.EOF {
			return result, nil
		}
		if err != nil {
			return nil, err
		}
	}
	for req.Count == nil || len(result.Lines) < *req.Count {
		line, err := reader.ReadString('\n')
		if err != nil && err != io.EOF {
			return nil, err
		}
		if len(line) > 0 {
			line = strings.TrimSuffix(line, "\n")
			result.Lines = append(result.Lines, strings.TrimSuffix(line, "\r"))
		}
		if err == io.EOF {
			break
		}
	}
	return result, nil
}

// discardJSONLLine skips a record in chunks and reports whether it saw any bytes.
func discardJSONLLine(reader *bufio.Reader) (bool, error) {
	hasData := false
	for {
		chunk, err := reader.ReadSlice('\n')
		hasData = hasData || len(chunk) > 0
		if err != bufio.ErrBufferFull {
			return hasData, err
		}
	}
}

// JSONLReadTail reads only the suffix needed for a reverse page. A bounded
// doubling window keeps the common case to one ReadAt while still supporting
// unusually large individual records without imposing a line-size limit.
func (localStorage) JSONLReadTail(req *fsmodel.JSONLTailRequest) (*fsmodel.JSONLTailResult, error) {
	return readJSONLTailFile(req.File, req.BeforeOffset, req.Count)
}

func readJSONLTailFile(file string, beforeOffset int64, count int) (*fsmodel.JSONLTailResult, error) {
	if count <= 0 {
		return nil, fmt.Errorf("count must be positive")
	}
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	fileSize := info.Size()
	end := beforeOffset
	if end <= 0 {
		end = fileSize
	}
	if end > fileSize {
		return nil, fmt.Errorf("before offset %d exceeds file size %d", end, fileSize)
	}
	if end == 0 {
		return &fsmodel.JSONLTailResult{FileSize: fileSize}, nil
	}

	window := int64(64 * 1024)
	for {
		start := end - window
		if start < 0 {
			start = 0
		}
		readStart := start
		if readStart > 0 {
			// Include the preceding byte so jsonlTailWindow can distinguish an
			// exact line boundary from a partial first line.
			readStart--
		}
		buf := make([]byte, end-readStart)
		if _, err := f.ReadAt(buf, readStart); err != nil && err != io.EOF {
			return nil, err
		}
		result := jsonlTailWindow(buf, readStart, end, fileSize, count)
		if len(result.Lines) >= count || start == 0 {
			return result, nil
		}
		window *= 2
	}
}

func jsonlTailWindow(buf []byte, absoluteStart, end, fileSize int64, count int) *fsmodel.JSONLTailResult {
	trimmedEnd := len(buf)
	for trimmedEnd > 0 && (buf[trimmedEnd-1] == '\n' || buf[trimmedEnd-1] == '\r') {
		trimmedEnd--
	}

	type lineSpan struct{ start, end int }
	spans := make([]lineSpan, 0, count)
	lineEnd := trimmedEnd
	for lineEnd > 0 && len(spans) < count {
		newline := bytes.LastIndexByte(buf[:lineEnd], '\n')
		lineStart := newline + 1
		if newline < 0 && absoluteStart > 0 {
			break // the first line in this window is incomplete
		}
		actualEnd := lineEnd
		if actualEnd > lineStart && buf[actualEnd-1] == '\r' {
			actualEnd--
		}
		if actualEnd > lineStart {
			spans = append(spans, lineSpan{start: lineStart, end: actualEnd})
		}
		if newline < 0 {
			lineEnd = 0
		} else {
			lineEnd = newline
		}
	}

	lines := make([]string, len(spans))
	offsets := make([]int64, len(spans))
	for i := range spans {
		span := spans[len(spans)-1-i]
		lines[i] = string(buf[span.start:span.end])
		offsets[i] = absoluteStart + int64(span.start)
	}
	startOffset := end
	if len(offsets) > 0 {
		startOffset = offsets[0]
	}
	return &fsmodel.JSONLTailResult{
		Lines:       lines,
		LineOffsets: offsets,
		StartOffset: startOffset,
		EndOffset:   end,
		FileSize:    fileSize,
		HasMore:     startOffset > 0,
	}
}

func (localStorage) JSONLAppendLine(req *fsmodel.JSONLAppendRequest) error {
	for index, line := range req.JSONString {
		if strings.TrimSpace(line) == "" {
			return fmt.Errorf("json_string[%d] is empty", index)
		}
	}

	file, err := os.OpenFile(req.File, os.O_APPEND|os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}

	writer := bufio.NewWriter(file)
	if info.Size() > 0 {
		// Older files may omit the final newline. Separate the new record
		// from the last one while holding the caller's per-file write lock.
		var last [1]byte
		if _, err := file.ReadAt(last[:], info.Size()-1); err != nil {
			return err
		}
		if last[0] != '\n' {
			if err := writer.WriteByte('\n'); err != nil {
				return err
			}
		}
	}
	for _, line := range req.JSONString {
		if _, err := writer.WriteString(line); err != nil {
			return err
		}
		if !strings.HasSuffix(line, "\n") {
			if err := writer.WriteByte('\n'); err != nil {
				return err
			}
		}
	}
	if err := writer.Flush(); err != nil {
		return err
	}
	return file.Sync()
}
