package terminal

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"

	"github.com/charmbracelet/x/conpty"
	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/types/model"
	"golang.org/x/sys/windows"
)

func startProcess(workdir string, size model.TerminalSize) (*process, error) {
	if windows.RtlGetVersion().BuildNumber < 17763 {
		return nil, fmt.Errorf("interactive terminals require Windows 10 version 1809 or later")
	}
	path, args, err := findWindowsShell()
	if err != nil {
		return nil, err
	}
	device, err := conpty.New(size.Cols, size.Rows, 0)
	if err != nil {
		return nil, fmt.Errorf("open Windows pseudo-console: %w", err)
	}
	pid, handle, err := device.Spawn(path, append([]string{path}, args...), &syscall.ProcAttr{Dir: workdir})
	if err != nil {
		_ = device.Close()
		return nil, fmt.Errorf("start shell %q in %q: %w", path, workdir, err)
	}
	proc, err := os.FindProcess(pid)
	_ = windows.CloseHandle(windows.Handle(handle))
	if err != nil {
		_ = device.Close()
		return nil, fmt.Errorf("open shell process: %w", err)
	}
	return &process{
		ReadWriter: struct {
			io.Reader
			io.Writer
		}{device.OutPipe(), device.InPipe()},
		shell:  filepath.Base(path),
		resize: func(size model.TerminalSize) error { return device.Resize(size.Cols, size.Rows) },
		wait: func() (int, error) {
			state, err := proc.Wait()
			if err != nil {
				return -1, fmt.Errorf("wait for shell: %w", err)
			}
			return state.ExitCode(), nil
		},
		close: func() { _ = device.Close() },
		kill:  func() { _ = proc.Kill() },
	}, nil
}

func findWindowsShell() (string, []string, error) {
	for _, shell := range []string{"pwsh.exe", "powershell.exe"} {
		if path, err := executil.LookPath(shell); err == nil {
			return path, []string{"-NoLogo"}, nil
		}
	}
	path, err := executil.LookPath("cmd.exe")
	if err != nil {
		return "", nil, fmt.Errorf("find interactive Windows shell: %w", err)
	}
	return path, []string{"/d"}, nil
}
