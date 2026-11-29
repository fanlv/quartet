package storage

import "os"

func outputPath() string {
	path, _ := os.Readlink("/proc/self/fd/1")
	return path
}
