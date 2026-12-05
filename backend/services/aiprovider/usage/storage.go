package usage

import (
	"os"
	"path/filepath"
	"strings"
)

type LocalStorageDirectory struct {
	AIProvider string
	Path       string
}

// LocalStorageDirectories lists the local stores this package knows how to
// read. Discover their locations without loading or refreshing credentials.
func LocalStorageDirectories() []LocalStorageDirectory {
	var dirs []LocalStorageDirectory
	addFileParent := func(name, file string) {
		if file != "" {
			dirs = append(dirs, LocalStorageDirectory{AIProvider: name, Path: filepath.Dir(file)})
		}
	}
	addFileParent("Cursor", cursorCLIAuthPath())
	addFileParent("Cursor", cursorCLIConfigPath())
	addFileParent("Antigravity", antigravityOAuthPath())
	if home, err := os.UserHomeDir(); err == nil {
		dirs = append(dirs,
			LocalStorageDirectory{AIProvider: "Claude Code", Path: filepath.Join(home, ".claude")},
			LocalStorageDirectory{AIProvider: "Qoder", Path: filepath.Join(home, qoderConfigDir)},
			LocalStorageDirectory{AIProvider: "Kimi", Path: filepath.Join(home, ".kimi")},
		)
		codeHome := strings.TrimSpace(os.Getenv("KIMI_CODE_HOME"))
		if codeHome == "" {
			codeHome = filepath.Join(home, ".kimi-code")
		}
		dirs = append(dirs, LocalStorageDirectory{AIProvider: "Kimi", Path: codeHome})
	}
	if kimi := strings.TrimSpace(os.Getenv("KIMI_HOME")); kimi != "" {
		dirs = append(dirs, LocalStorageDirectory{AIProvider: "Kimi", Path: kimi})
	}
	seen := make(map[string]bool)
	unique := dirs[:0]
	for _, dir := range dirs {
		if !seen[dir.Path] {
			unique = append(unique, dir)
			seen[dir.Path] = true
		}
	}
	return unique
}
