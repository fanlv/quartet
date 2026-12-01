//go:build unix

package systemstats

import (
	"fmt"
	"os"
	"runtime"
	"syscall"
)

func systemDiskPath() (string, error) {
	if runtime.GOOS == "darwin" {
		// The read-only macOS root and the writable Data volume share the
		// system disk. Most local data directories are on the Data volume.
		const dataVolume = "/System/Volumes/Data"
		_, err := os.Stat(dataVolume)
		if !os.IsNotExist(err) {
			return dataVolume, err
		}
	}
	return "/", nil
}

func sameVolume(first, second string) (bool, error) {
	firstInfo, err := os.Stat(first)
	if err != nil {
		return false, err
	}
	secondInfo, err := os.Stat(second)
	if err != nil {
		return false, err
	}
	firstStat, firstOK := firstInfo.Sys().(*syscall.Stat_t)
	secondStat, secondOK := secondInfo.Sys().(*syscall.Stat_t)
	if !firstOK || !secondOK {
		return false, fmt.Errorf("cannot identify filesystem devices for %q and %q", first, second)
	}
	return firstStat.Dev == secondStat.Dev, nil
}
