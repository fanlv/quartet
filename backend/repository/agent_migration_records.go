package repository

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/fanlv/quartet/backend/types/path"
)

var legacyAgentKeys = map[string]string{
	"workspaceId": "agentId", "workspaceIds": "agentIds", "workspace_id": "agent_id",
	"workspaceName": "agentName", "workspaceTitle": "agentTitle", "workspaceWorkdir": "agentWorkdir",
	"workspaceCount": "agentCount", "workspaces": "agents", "im_workspace_id": "im_agent_id",
	"shareShowWorkspaceName": "shareShowAgentName", "showWorkspaceName": "showAgentName",
	"targetWorkspaceId": "targetAgentId", "workflowWorkspaceId": "workflowAgentId",
	"configWorkspaceId": "configAgentId",
}

func migrateAgentRecord(record any) (bool, error) {
	switch record := record.(type) {
	case []any:
		changed := false
		for _, item := range record {
			updated, err := migrateAgentRecord(item)
			if err != nil {
				return false, err
			}
			changed = changed || updated
		}
		return changed, nil
	case map[string]any:
		changed := false
		for oldKey, key := range legacyAgentKeys {
			if value, exists := record[oldKey]; exists {
				if current, exists := record[key]; !exists || current == nil || current == "" {
					record[key] = value
				}
				delete(record, oldKey)
				changed = true
			}
		}
		for key, value := range record {
			switch key {
			case "agentId", "agent_id", "im_agent_id", "mainAgentId", "targetAgentId", "workflowAgentId", "configAgentId":
				if id, ok := value.(string); ok && migratedAgentID(id) != id {
					record[key] = migratedAgentID(id)
					changed = true
				}
			case "agents":
				if agents, ok := value.(map[string]any); ok {
					for oldID, item := range agents {
						id := migratedAgentID(oldID)
						if id == oldID {
							continue
						}
						if _, exists := agents[id]; exists {
							return false, fmt.Errorf("usage records for %q and %q conflict", oldID, id)
						}
						agents[id] = item
						delete(agents, oldID)
						changed = true
					}
				}
			case "agent":
				if identity, ok := value.(map[string]any); ok {
					if id, ok := identity["id"].(string); ok && migratedAgentID(id) != id {
						identity["id"] = migratedAgentID(id)
						changed = true
					}
				}
			case "avatarUrl":
				if url, ok := value.(string); ok && strings.HasPrefix(url, "/api/v1/agent/ws-") {
					record[key] = strings.Replace(url, "/api/v1/agent/ws-", "/api/v1/agent/agent-", 1)
					changed = true
				}
			case "type":
				if value == "switch_workspace" {
					record[key] = "switch_agent"
					changed = true
				}
			case "permissions":
				if permissions, ok := value.([]any); ok {
					updated, changedPermissions, err := migrateAgentPermissions(permissions)
					if err != nil {
						return false, err
					}
					if changedPermissions {
						record[key] = updated
						changed = true
					}
				}
			case "arguments", "metadata", "variables", "inputs", "outputs", "result", "payload":
				// Keep application content and Workflow variables byte-for-byte when possible.
				continue
			}
			updated, err := migrateAgentRecord(value)
			if err != nil {
				return false, err
			}
			changed = changed || updated
		}
		return changed, nil
	}
	return false, nil
}

func migrateAgentPermissions(old []any) ([]string, bool, error) {
	permissions := make([]string, 0, len(old))
	changed := false
	for _, permission := range old {
		id, ok := permission.(string)
		if !ok {
			return nil, false, fmt.Errorf("expected string permission, got %T", permission)
		}
		var values []string
		switch id {
		case "workspace.read":
			values = []string{"agent.read", "message-presets.read", "recent-dirs.read"}
			changed = true
		case "workspace.write":
			values = []string{"message-presets.write", "recent-dirs.write"}
			changed = true
		default:
			values = []string{id}
		}
		for _, value := range values {
			if !slices.Contains(permissions, value) {
				permissions = append(permissions, value)
			}
		}
	}
	return permissions, changed, nil
}

func migrateAgentReferences() error {
	data, err := path.QuartetDataDir()
	if err != nil {
		return err
	}
	config, err := path.QuartetConfigDir()
	if err != nil {
		return err
	}
	state, err := path.QuartetStateDir()
	if err != nil {
		return err
	}
	root, err := path.LocalMemoryDir()
	if err != nil {
		return err
	}
	agents, err := NewAgentRepo()
	if err != nil {
		return err
	}
	definitions := filepath.Join(config, "schedules")
	ledgers := filepath.Join(state, "schedules", "timers")
	workflows := filepath.Join(config, "graph-workflows")
	migrate := func(file string, record any) (bool, error) {
		switch filepath.Dir(file) {
		case ledgers:
			return migrateTimerApproval(file, definitions, record)
		case workflows:
			return migrateWorkflowRecord(record, agents)
		default:
			return migrateAgentRecord(record)
		}
	}
	for _, directory := range []string{
		filepath.Join(data, "settings.json"), path.IMJobMappingDir(), path.UserInputDir(),
		filepath.Join(config, "auth", "roles"), workflows, filepath.Join(state, "schedules"), definitions,
		filepath.Join(config, "message-presets", "agents"),
		filepath.Join(filepath.Dir(config), "usage-stats"),
	} {
		if err := rewriteAgentFiles(directory, root, filepath.Join(state, agentMigrationMarker+"-backup"), migrate); err != nil {
			return err
		}
	}
	presets := filepath.Join(config, "message-presets", "workspaces")
	return walkMigrationFiles(presets, func(file string, _ fs.DirEntry) error {
		if filepath.Ext(file) != ".json" {
			return nil
		}
		id := migratedAgentID(strings.TrimSuffix(filepath.Base(file), ".json"))
		destination, err := path.AgentMessagePresetsFile(id)
		if err != nil {
			return err
		}
		if _, err := os.Stat(destination); !errors.Is(err, os.ErrNotExist) {
			return err
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		updated, err := rewriteAgentRecord(file, raw, func(_ string, value any) (bool, error) { return migrateAgentRecord(value) })
		if err != nil {
			return err
		}
		return AtomicWriteFile(destination, updated, 0600)
	})
}

type agentRecordMigration func(file string, record any) (bool, error)

func rewriteAgentRecords(root string, migrate agentRecordMigration) error {
	return rewriteAgentRecordsWithBackup(root, migrate, nil)
}

func rewriteAgentFiles(root, relativeTo, backup string, migrate agentRecordMigration) error {
	return rewriteAgentRecordsWithBackup(root, migrate, func(file string, raw []byte, mode fs.FileMode) error {
		rel, err := filepath.Rel(relativeTo, file)
		if err != nil {
			return err
		}
		if !filepath.IsLocal(rel) {
			return fmt.Errorf("migration record %q is outside LOCAL_MEMORY", file)
		}
		original := filepath.Join(backup, rel)
		if _, err := os.Stat(original); !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return AtomicWriteFile(original, raw, mode)
	})
}

func rewriteAgentRecordsWithBackup(root string, migrate agentRecordMigration, backup func(string, []byte, fs.FileMode) error) error {
	return walkMigrationFiles(root, func(file string, entry fs.DirEntry) error {
		ext := filepath.Ext(file)
		if ext != ".json" && ext != ".jsonl" {
			return nil
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		var updated []byte
		if ext == ".json" {
			updated, err = rewriteAgentRecord(file, raw, migrate)
		} else {
			updated, err = rewriteAgentRecordLines(file, raw, migrate)
		}
		if err != nil {
			return err
		}
		if bytes.Equal(updated, raw) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if backup != nil {
			if err := backup(file, raw, info.Mode().Perm()); err != nil {
				return err
			}
		}
		return AtomicWriteFile(file, updated, info.Mode().Perm())
	})
}

func rewriteAgentRecordLines(file string, raw []byte, migrate agentRecordMigration) ([]byte, error) {
	var out bytes.Buffer
	for number, line := range bytes.SplitAfter(raw, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			out.Write(line)
			continue
		}
		updated, err := rewriteAgentRecord(file, line, migrate)
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", number+1, err)
		}
		out.Write(updated)
	}
	return out.Bytes(), nil
}

func rewriteAgentRecord(file string, raw []byte, migrate agentRecordMigration) ([]byte, error) {
	var record any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&record); err != nil {
		return nil, fmt.Errorf("decode %s: %w", file, err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil, fmt.Errorf("invalid trailing data in %s", file)
	}
	changed, err := migrate(file, record)
	if err != nil {
		return nil, fmt.Errorf("migrate %s: %w", file, err)
	}
	if !changed {
		return raw, nil
	}
	updated, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	if bytes.HasSuffix(raw, []byte("\n")) {
		updated = append(updated, '\n')
	}
	return updated, nil
}
