package repository

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/path"
)

const agentMigrationMarker = "agent-migration-v1"

func migratedAgentID(id string) string {
	if suffix, ok := strings.CutPrefix(id, "ws-"); ok {
		return "agent-" + suffix
	}
	return id
}

func agentMigrationPending() (string, bool, error) {
	state, err := path.QuartetStateDir()
	if err != nil {
		return "", false, err
	}
	marker := filepath.Join(state, agentMigrationMarker)
	_, err = os.Stat(marker)
	if errors.Is(err, os.ErrNotExist) {
		return marker, true, nil
	}
	return marker, false, err
}

type legacyWorkspaceProfile struct {
	ID                string    `json:"id"`
	Version           uint64    `json:"version"`
	Title             string    `json:"title"`
	Description       string    `json:"description"`
	Workdir           string    `json:"workdir"`
	DefaultAIProvider string    `json:"defaultAIProvider"`
	DefaultAgent      string    `json:"defaultAgent"`
	DefaultModel      string    `json:"defaultModel"`
	Color             string    `json:"color"`
	Favorite          bool      `json:"favorite"`
	SortOrder         int       `json:"sortOrder"`
	CreatedAt         time.Time `json:"createdAt"`
	UpdatedAt         time.Time `json:"updatedAt"`
	Deleted           bool      `json:"deleted"`
}

// MigrateAgentProfiles prepares portable profiles and local directory bindings
// before the service selects the main Agent. Original files remain available
// for recovery. A profile published under its new ID takes precedence.
func MigrateAgentProfiles(ctx context.Context, repo *AgentRepo, resolveProvider func(context.Context, string) (string, error)) ([]string, error) {
	_, pending, err := agentMigrationPending()
	if !pending || err != nil {
		return nil, err
	}
	dataDir, err := path.QuartetDataDir()
	if err != nil {
		return nil, err
	}
	legacyRoot := filepath.Join(dataDir, "workspaces")
	workspaceIDs, err := migrationDirectories(legacyRoot)
	if err != nil {
		return nil, err
	}
	profileIDs, err := migrationDirectories(repo.configDir)
	if err != nil {
		return nil, err
	}
	directoryIDs, err := repo.listDirectoryIDs()
	if err != nil {
		return nil, err
	}
	ids := append(append(workspaceIDs, profileIDs...), directoryIDs...)
	slices.Sort(ids)
	var warnings []string
	for _, oldID := range slices.Compact(ids) {
		id := migratedAgentID(oldID)
		if id == oldID {
			continue
		}
		if err := validateID(id); err != nil {
			return nil, fmt.Errorf("migrate Agent %q: %w", oldID, err)
		}
		profile, err := readJSONFile[legacyWorkspaceProfile](filepath.Join(legacyRoot, oldID, ".meta", "workspace.json"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		if profile != nil && profile.ID != oldID {
			return nil, fmt.Errorf("stored Workspace ID %q does not match directory %q", profile.ID, oldID)
		}
		if err := copyAgentAssets(repo, oldID, id); err != nil {
			return nil, err
		}
		if _, err := repo.Load(id); errors.Is(err, os.ErrNotExist) {
			config, err := repo.Load(oldID)
			if errors.Is(err, os.ErrNotExist) && profile != nil {
				config = profile.agentConfig()
				if config.DefaultAIProvider != "" && resolveProvider != nil {
					provider, err := resolveProvider(ctx, config.DefaultAIProvider)
					if err != nil {
						warnings = append(warnings, fmt.Sprintf("Agent %q default AI Provider: %v", id, err))
					} else {
						config.DefaultAIProvider = provider
					}
				}
			} else if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
			if config != nil {
				config.ID = id
				if err := repo.Save(*config); err != nil {
					return nil, err
				}
			}
		} else if err != nil {
			return nil, err
		}
		if err := migrateAgentDirectory(repo, oldID, id, profile); err != nil {
			return nil, err
		}
	}
	main, err := repo.MainAgentID()
	if err != nil {
		return nil, err
	}
	if id := migratedAgentID(main); id != main {
		return warnings, repo.SaveMainAgentID(id)
	}
	if main == "" {
		id := migratedAgentID("ws-1")
		if config, err := repo.Load(id); err == nil && !config.Deleted {
			return warnings, repo.SaveMainAgentID(id)
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	return warnings, nil
}

func (p legacyWorkspaceProfile) agentConfig() *model.AgentConfig {
	name := strings.TrimSpace(p.Title)
	if name == "" {
		name = migratedAgentID(p.ID)
	}
	provider := p.DefaultAIProvider
	if provider == "" {
		provider = p.DefaultAgent
	}
	return &model.AgentConfig{
		ID: p.ID, Name: name, Description: p.Description, DefaultAIProvider: provider,
		DefaultModel: p.DefaultModel, Color: p.Color, Favorite: p.Favorite, SortOrder: p.SortOrder,
		Version: max(p.Version, 1), CreatedAt: p.CreatedAt, UpdatedAt: p.UpdatedAt, Deleted: p.Deleted,
	}
}

func migrateAgentDirectory(repo *AgentRepo, oldID, id string, profile *legacyWorkspaceProfile) error {
	if _, err := repo.Directory(id); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	directory, err := repo.Directory(oldID)
	if errors.Is(err, os.ErrNotExist) && profile != nil {
		directory = &model.AgentDirectory{Workdir: profile.Workdir}
	} else if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return repo.SaveDirectory(id, *directory)
}

func copyAgentAssets(repo *AgentRepo, oldID, id string) error {
	assets, err := migrationDirectories(filepath.Join(repo.configDir, oldID, "assets"))
	if err != nil {
		return err
	}
	for _, digest := range assets {
		for _, name := range []string{"AGENTS.md", "avatar"} {
			raw, err := repo.ReadAsset(oldID, name, digest)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			if _, err := repo.SaveAsset(id, name, raw); err != nil {
				return err
			}
		}
	}
	return nil
}

func migrationDirectories(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() && !strings.HasPrefix(entry.Name(), ".") {
			names = append(names, entry.Name())
		}
	}
	return names, nil
}

// MigrateAgentData completes the upgrade before any services load mutable
// Job, role, or schedule records. A retry resumes the same conversion.
func MigrateAgentData(mainAgentID string) error {
	marker, pending, err := agentMigrationPending()
	if !pending || err != nil {
		return err
	}
	dataDir, err := path.QuartetDataDir()
	if err != nil {
		return err
	}
	if err := migrateJobs(filepath.Join(dataDir, "workspaces"), mainAgentID); err != nil {
		return err
	}
	if err := migrateAgentReferences(); err != nil {
		return err
	}
	return AtomicWriteFile(marker, []byte("1\n"), 0600)
}

func migrateJobs(legacyRoot, mainAgentID string) error {
	ids, err := migrationDirectories(legacyRoot)
	if err != nil {
		return err
	}
	type sourceJob struct{ dir, agentID string }
	sources := make(map[string]sourceJob)
	var jobIDs []string
	for _, oldID := range ids {
		jobs := filepath.Join(legacyRoot, oldID, "jobs")
		names, err := migrationDirectories(jobs)
		if err != nil {
			return err
		}
		for _, jobID := range names {
			source := filepath.Join(jobs, jobID)
			if _, err := os.Stat(path.JobMetaFilePath(source)); errors.Is(err, os.ErrNotExist) {
				continue
			} else if err != nil {
				return err
			}
			if err := validateJobID(jobID); err != nil {
				return fmt.Errorf("invalid Job directory %q: %w", source, err)
			}
			if prior, exists := sources[jobID]; exists {
				return fmt.Errorf("Job %q has multiple records: %s and %s", jobID, prior.dir, source)
			}
			sources[jobID] = sourceJob{dir: source, agentID: migratedAgentID(oldID)}
			jobIDs = append(jobIDs, jobID)
		}
	}
	for _, jobID := range jobIDs {
		source := sources[jobID]
		if err := copyMigratedJob(jobID, source.dir, source.agentID, mainAgentID); err != nil {
			return fmt.Errorf("migrate Job %q: %w", jobID, err)
		}
	}
	return nil
}

func copyMigratedJob(jobID, source, agentID, mainAgentID string) error {
	destination := path.LocalJobDir(jobID)
	const sourceFile = ".agent-migration-source"
	origin := filepath.Base(filepath.Dir(filepath.Dir(source)))
	if _, err := os.Lstat(destination); err == nil {
		previous, readErr := os.ReadFile(filepath.Join(destination, sourceFile))
		if readErr == nil && string(previous) == origin {
			return nil
		}
		return fmt.Errorf("record already exists at %s; legacy source is %s", destination, source)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(path.LocalJobsDir(), 0700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(path.LocalJobsDir(), ".agent-migration-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err := os.CopyFS(stage, os.DirFS(source)); err != nil {
		return err
	}
	if err := rewriteAgentRecords(stage, func(file string, record any) (bool, error) {
		if file != path.JobMetaFilePath(stage) {
			return migrateAgentRecord(record)
		}
		job, ok := record.(map[string]any)
		if !ok || job["id"] != jobID {
			return false, fmt.Errorf("invalid Job metadata in %s", file)
		}
		legacyID, _ := job["workspaceId"].(string)
		updated, err := migrateAgentRecord(job)
		if err != nil {
			return false, err
		}
		if id, _ := job["agentId"].(string); id == "" {
			if agentID == "" {
				agentID = mainAgentID
			}
			if agentID == "" {
				return false, fmt.Errorf("choose a main Agent before migrating Job %q", jobID)
			}
			job["agentId"] = agentID
			updated = true
		}
		metadataUpdated, err := migrateJobExecutionMetadata(stage, job, legacyID)
		return updated || metadataUpdated, err
	}); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(stage, sourceFile), []byte(origin), 0600); err != nil {
		return err
	}
	return os.Rename(stage, destination)
}

func walkMigrationFiles(root string, visit func(string, fs.DirEntry) error) error {
	return filepath.WalkDir(root, func(file string, entry fs.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) && file == root {
			return nil
		}
		if err != nil {
			return err
		}
		if entry.IsDir() || !entry.Type().IsRegular() {
			return nil
		}
		return visit(file, entry)
	})
}
