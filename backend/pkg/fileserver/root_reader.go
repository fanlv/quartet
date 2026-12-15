package fileserver

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	fsmodel "github.com/fanlv/quartet/backend/pkg/fileserver/model"
)

// ErrUnsupportedFileMode indicates a path that cannot be opened for preview.
var ErrUnsupportedFileMode = errors.New("path is not a regular file")

// NewRootFileReader reads absolute paths anchored at a trusted directory.
// Each filesystem operation resolves its relative path through os.Root.
func NewRootFileReader(directory string) FileReader {
	return rootFileReader{directory: directory}
}

type rootFileReader struct {
	directory string
}

func (r rootFileReader) open(path string) (*os.Root, string, error) {
	name, err := filepath.Rel(r.directory, path)
	if err != nil || !filepath.IsLocal(name) {
		return nil, "", &os.PathError{Op: "open", Path: path, Err: os.ErrPermission}
	}
	root, err := os.OpenRoot(r.directory)
	return root, name, err
}

func (r rootFileReader) FileStat(req *fsmodel.FileStatRequest) (*fsmodel.FileStatResult, error) {
	root, name, err := r.open(req.Path)
	if err != nil {
		return fileStatResult(nil, err)
	}
	defer root.Close()

	info, err := root.Stat(name)
	if err == nil && !info.IsDir() && !info.Mode().IsRegular() {
		err = &os.PathError{Op: "stat", Path: req.Path, Err: ErrUnsupportedFileMode}
	}
	return fileStatResult(info, err)
}

func (r rootFileReader) FileList(req *fsmodel.FileListRequest) (*fsmodel.FileListResult, error) {
	root, name, err := r.open(req.Path)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	dir, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	defer dir.Close()

	entries, err := fs.ReadDir(dir.FS(), ".")
	if err != nil {
		return nil, err
	}
	entries = slices.DeleteFunc(entries, func(entry fs.DirEntry) bool {
		return !entry.IsDir() && !entry.Type().IsRegular()
	})
	return fileListResult(req.Path, entries), nil
}

func (r rootFileReader) FileDownload(path string) (*os.File, error) {
	root, name, err := r.open(path)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	// The entry can change after a stat. Open without blocking on a pipe and
	// check the opened file's mode before handing it to the caller.
	file, err := root.OpenFile(name, os.O_RDONLY|nonblockingReadFlag, 0)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() {
		file.Close()
		return nil, &os.PathError{Op: "open", Path: path, Err: ErrUnsupportedFileMode}
	}
	return file, nil
}
