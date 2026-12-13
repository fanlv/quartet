package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

type AgentRepo struct {
	configDir string
	stateDir  string
}

const agentSelectionFile = "selection.json"

type agentSelection struct {
	MainAgentID string `json:"mainAgentId"`
}

func NewAgentRepo() (*AgentRepo, error) {
	configDir, err := typepath.AgentConfigDir()
	if err != nil {
		return nil, err
	}
	stateDir, err := typepath.AgentStateDir()
	if err != nil {
		return nil, err
	}
	return &AgentRepo{configDir: configDir, stateDir: stateDir}, nil
}

func (r *AgentRepo) MainAgentID() (string, error) {
	file := filepath.Join(r.configDir, agentSelectionFile)
	selection, err := readJSONFile[agentSelection](file)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if err := validateID(selection.MainAgentID); err != nil {
		return "", fmt.Errorf("invalid main Agent in %s: %w", file, err)
	}
	return selection.MainAgentID, nil
}

func (r *AgentRepo) SaveMainAgentID(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	file := filepath.Join(r.configDir, agentSelectionFile)
	return writeJSONFile(file, agentSelection{MainAgentID: id}, 0600)
}

func (r *AgentRepo) ListIDs() ([]string, error) {
	items, err := os.ReadDir(r.configDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("list Agents in %s: %w", r.configDir, err)
	}
	var ids []string
	for _, item := range items {
		if !item.IsDir() || !strings.HasPrefix(item.Name(), "agent-") {
			continue
		}
		// A profile can be published after its assets, during creation or sync.
		if _, err := os.Stat(r.profilePath(item.Name())); errors.Is(err, os.ErrNotExist) {
			continue
		}
		ids = append(ids, item.Name())
	}
	return ids, nil
}

func (r *AgentRepo) Load(id string) (*model.AgentConfig, error) {
	if err := validateID(id); err != nil {
		return nil, err
	}
	file := r.profilePath(id)
	config, err := readJSONFile[model.AgentConfig](file)
	if err != nil {
		return nil, err
	}
	if config.ID != id || strings.TrimSpace(config.Name) == "" {
		return nil, fmt.Errorf("invalid Agent ID or name in %s", file)
	}
	return config, nil
}

func (r *AgentRepo) Save(config model.AgentConfig) error {
	if err := validateID(config.ID); err != nil {
		return err
	}
	return writeJSONFile(r.profilePath(config.ID), config, 0600)
}

func (r *AgentRepo) profilePath(id string) string {
	return filepath.Join(r.configDir, id, "agent.json")
}

func (r *AgentRepo) Directory(id string) (*model.AgentDirectory, error) {
	if err := validateID(id); err != nil {
		return nil, err
	}
	return readJSONFile[model.AgentDirectory](filepath.Join(r.stateDir, id+".json"))
}

func (r *AgentRepo) SaveDirectory(id string, directory model.AgentDirectory) error {
	if err := validateID(id); err != nil {
		return err
	}
	return writeJSONFile(filepath.Join(r.stateDir, id+".json"), directory, 0600)
}

func (r *AgentRepo) RemoveDirectory(id string) error {
	if err := validateID(id); err != nil {
		return err
	}
	err := os.Remove(filepath.Join(r.stateDir, id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (r *AgentRepo) ListDirectoryIDs() ([]string, error) {
	ids, err := r.listDirectoryIDs()
	return slices.DeleteFunc(ids, func(id string) bool { return !strings.HasPrefix(id, "agent-") }), err
}

func (r *AgentRepo) listDirectoryIDs() ([]string, error) {
	items, err := os.ReadDir(r.stateDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("list local Agent bindings in %s: %w", r.stateDir, err)
	}
	var ids []string
	for _, item := range items {
		if !item.IsDir() && strings.HasSuffix(item.Name(), ".json") && !strings.HasPrefix(item.Name(), ".") {
			ids = append(ids, strings.TrimSuffix(item.Name(), ".json"))
		}
	}
	return ids, nil
}

// Store assets by content so a running job can still display the avatar it
// captured even after the Agent changes or is deleted.
func (r *AgentRepo) SaveAsset(id, name string, data []byte) (string, error) {
	hash := sha256.Sum256(data)
	digest := hex.EncodeToString(hash[:])
	file, err := r.assetPath(id, name, digest)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return "", fmt.Errorf("create Agent asset directory: %w", err)
	}
	if err := AtomicWriteFile(file, data, 0600); err != nil {
		return "", fmt.Errorf("save Agent asset %s: %w", file, err)
	}
	return digest, nil
}

func (r *AgentRepo) ReadAsset(id, name, digest string) ([]byte, error) {
	file, err := r.assetPath(id, name, digest)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil, fmt.Errorf("read Agent asset %s: %w", file, err)
	}
	hash := sha256.Sum256(raw)
	if hex.EncodeToString(hash[:]) != digest {
		return nil, fmt.Errorf("Agent asset %s does not match its recorded digest", file)
	}
	return raw, nil
}

func (r *AgentRepo) assetPath(id, name, digest string) (string, error) {
	if err := validateID(id); err != nil {
		return "", err
	}
	if name != "AGENTS.md" && name != "avatar" {
		return "", fmt.Errorf("invalid Agent asset name %q", name)
	}
	if decoded, err := hex.DecodeString(digest); err != nil || len(decoded) != sha256.Size {
		return "", fmt.Errorf("invalid Agent asset digest %q", digest)
	}
	return filepath.Join(r.configDir, id, "assets", digest, name), nil
}
