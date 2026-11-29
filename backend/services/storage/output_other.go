//go:build !darwin && !linux

package storage

import "io/fs"

func outputPath() string          { return "" }
func outputAppends() bool         { return false }
func singleLink(fs.FileInfo) bool { return false }
