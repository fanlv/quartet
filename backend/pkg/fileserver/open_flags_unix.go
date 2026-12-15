//go:build unix

package fileserver

import "syscall"

const nonblockingReadFlag = syscall.O_NONBLOCK
