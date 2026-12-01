package systemstats

import (
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func systemDiskPath() (string, error) {
	path, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return "", err
	}
	return volumeMountPath(path)
}

func sameVolume(first, second string) (bool, error) {
	firstMount, err := volumeMountPath(first)
	if err != nil {
		return false, err
	}
	secondMount, err := volumeMountPath(second)
	if err != nil {
		return false, err
	}
	return strings.EqualFold(firstMount, secondMount), nil
}

func volumeMountPath(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	name, err := windows.UTF16PtrFromString(resolved)
	if err != nil {
		return "", err
	}
	var mount [windows.MAX_PATH + 1]uint16
	if err := windows.GetVolumePathName(name, &mount[0], uint32(len(mount))); err != nil {
		return "", fmt.Errorf("get volume mount path for %q: %w", path, err)
	}
	return windows.UTF16ToString(mount[:]), nil
}
