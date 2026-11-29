//go:build !windows

package terminal

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/types/model"
	"golang.org/x/sys/unix"
)

type unixTerminal struct{ *os.File }

func (t unixTerminal) Read(data []byte) (int, error) {
	n, err := t.File.Read(data)
	if errors.Is(err, unix.EIO) {
		// PTY masters on Linux report EIO when the last slave closes.
		return n, io.EOF
	}
	return n, err
}

func (t unixTerminal) Write(data []byte) (int, error) {
	if err := t.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return 0, err
	}
	return t.File.Write(data)
}

func startProcess(workdir string, size model.TerminalSize) (*process, error) {
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/sh"
	}
	path, err := executil.LookPath(shell)
	if err != nil {
		return nil, fmt.Errorf("find interactive shell %q: %w", shell, err)
	}
	master, slave, err := pty.Open()
	if err != nil {
		return nil, fmt.Errorf("open pseudo-terminal: %w", err)
	}
	defer master.Close()
	defer slave.Close()

	// Register the nonblocking master with Go's poller so Close interrupts
	// pending reads and writes, including when the browser disconnects.
	fd, err := unix.FcntlInt(master.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("duplicate pseudo-terminal descriptor: %w", err)
	}
	if err := unix.SetNonblock(fd, true); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("set pseudo-terminal nonblocking: %w", err)
	}
	device := unixTerminal{os.NewFile(uintptr(fd), master.Name())}
	resize := func(size model.TerminalSize) error {
		return pty.Setsize(device.File, &pty.Winsize{Cols: uint16(size.Cols), Rows: uint16(size.Rows)})
	}
	if err := resize(size); err != nil {
		_ = device.Close()
		return nil, fmt.Errorf("size pseudo-terminal: %w", err)
	}
	cmd := exec.Command(path, "-i")
	cmd.Dir = workdir
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if err := cmd.Start(); err != nil {
		_ = device.Close()
		return nil, fmt.Errorf("start shell %q in %q: %w", path, workdir, err)
	}
	return &process{
		ReadWriter: device,
		shell:      filepath.Base(path),
		resize:     resize,
		wait: func() (int, error) {
			err := cmd.Wait()
			var exit *exec.ExitError
			if err != nil && !errors.As(err, &exit) {
				return -1, fmt.Errorf("wait for shell: %w", err)
			}
			return cmd.ProcessState.ExitCode(), nil
		},
		close: func() {
			if conn, err := device.SyscallConn(); err == nil {
				_ = conn.Control(func(fd uintptr) {
					if fg, err := unix.IoctlGetInt(int(fd), unix.TIOCGPGRP); err == nil && fg > 0 && fg != cmd.Process.Pid {
						_ = unix.Kill(-fg, unix.SIGHUP)
					}
				})
			}
			_ = cmd.Process.Signal(unix.SIGHUP)
			_ = device.Close()
		},
		kill: func() { _ = cmd.Process.Kill() },
	}, nil
}
