package agent

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/fanlv/quartet/backend/pkg/fileserver"
	"github.com/fanlv/quartet/backend/pkg/logger"
)

func GitBranch(dir string) string {
	if !filepath.IsAbs(dir) {
		return ""
	}
	return resolveGitBranch(dir)
}

// resolveGitBranch walks up from startDir looking for a git directory and
// returns the checked-out branch name, or "" when none is found.
func resolveGitBranch(startDir string) string {
	dir := filepath.Clean(startDir)
	for {
		gitPath := filepath.Join(dir, ".git")
		if info, err := os.Stat(gitPath); err == nil {
			gitDir := gitPath
			if !info.IsDir() {
				// ".git" is a file (linked worktree / submodule); it points at
				// the real git directory via a "gitdir: <path>" line.
				gitDir = readGitdirPointer(gitPath, dir)
			}
			if gitDir != "" {
				return branchFromHead(filepath.Join(gitDir, "HEAD"))
			}
			return ""
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

// readGitdirPointer parses the "gitdir: <path>" pointer stored in a ".git"
// file and returns the absolute git directory it references (resolving
// relative pointers against baseDir).
func readGitdirPointer(gitFile, baseDir string) string {
	data, err := os.ReadFile(gitFile)
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(string(data))
	target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
	if target == "" || target == line {
		return ""
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(baseDir, target)
	}
	return target
}

// branchFromHead reads a git HEAD file and returns the branch name it points
// at. A detached HEAD (raw commit hash, with no "ref:" line) yields "".
func branchFromHead(headPath string) string {
	data, err := os.ReadFile(headPath)
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(string(data))
	ref := strings.TrimSpace(strings.TrimPrefix(line, "ref:"))
	if ref == "" || ref == line {
		return ""
	}
	return strings.TrimPrefix(ref, "refs/heads/")
}

// DefaultWorkdir picks a writable directory for the default Agent,
// in order of preference: FileManager UserHomeDir → $HOME → FileManager
// TempDir. Only the TempDir case logs a warning, since the other two are
// normal.
func DefaultWorkdir() string {
	sb := fileserver.GetFileManager()
	if home, err := sb.UserHomeDir(); err == nil && home.Path != "" {
		return home.Path
	}
	if envHome := os.Getenv("HOME"); envHome != "" {
		// UserHomeDir is the preferred source because it resolves the account's
		// real home even when $HOME is unset or points somewhere unexpected.
		// Falling back to the raw environment can therefore pick a different
		// directory — log it so operators can see it happened.
		logger.Warn("[Agent] UserHomeDir unavailable; defaulting workdir to host $HOME=%s", envHome)
		return envHome
	}
	// Last-resort fallback: both UserHomeDir and $HOME are unavailable
	// (happens in some container / minimal images). Use TempDir so the
	// directory is at least writable. An Agent with empty Workdir
	// would silently produce broken Jobs down the line.
	tmp, err := sb.TempDir()
	if err != nil || tmp.Path == "" {
		logger.Warn("[Agent] no HOME and no temp dir available; default Agent workdir unresolved")
		return ""
	}
	logger.Warn("[Agent] no HOME available; default Agent workdir falling back to %s", tmp.Path)
	return tmp.Path
}
