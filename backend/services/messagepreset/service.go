package messagepreset

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
	"github.com/google/uuid"
)

const (
	maxMessagesPerScope = 100
	maxContentBytes     = 32 * 1024
	maxNameRunes        = 80
)

var (
	ErrConflict   = repository.ErrMessagePresetConflict
	ErrNotFound   = errors.New("message preset agent not found")
	ErrValidation = errors.New("invalid message preset configuration")
)

type Service interface {
	GetGlobal() (*model.MessagePresetScopeResponse, error)
	GetAgent(agentID string) (*model.MessagePresetScopeResponse, error)
	GetEffective(agentID string) (*model.EffectiveMessagePresetsResponse, error)
	SaveGlobal(req model.SaveMessagePresetScopeRequest) (*model.MessagePresetScopeResponse, error)
	SaveAgent(agentID string, req model.SaveMessagePresetScopeRequest) (*model.MessagePresetScopeResponse, error)
	ListOrphans() (*model.ListOrphanMessagePresetsResponse, error)
	DeleteOrphan(agentID, revision string) error
	RebindOrphan(sourceAgentID string, req model.RebindMessagePresetRequest) error
}

type serviceImpl struct {
	repo   repository.MessagePresetRepo
	agents agentLookup
}

type agentLookup interface {
	Find(id string) (*model.AgentSummary, bool)
}

func NewService(agents agentLookup) (Service, error) {
	repo, err := repository.NewMessagePresetRepo()
	if err != nil {
		return nil, err
	}
	return &serviceImpl{repo: repo, agents: agents}, nil
}

func cloneMessages(items []model.MessagePreset) []model.MessagePreset {
	if len(items) == 0 {
		return []model.MessagePreset{}
	}
	return append([]model.MessagePreset(nil), items...)
}

func responseFromStored(stored *repository.StoredMessagePresetConfig) *model.MessagePresetScopeResponse {
	config := *stored.Config
	config.Messages = cloneMessages(stored.Config.Messages)
	return &model.MessagePresetScopeResponse{Code: 0, Revision: stored.Revision, Config: config}
}

func validateAndNormalize(config *model.MessagePresetConfig, global, generateIDs bool) error {
	if config == nil {
		return fmt.Errorf("%w: configuration is required", ErrValidation)
	}
	if config.SchemaVersion != model.MessagePresetSchemaVersion {
		return fmt.Errorf("%w: unsupported schemaVersion %d, expected %d", ErrValidation, config.SchemaVersion, model.MessagePresetSchemaVersion)
	}
	if global && (config.AgentID != "" || config.AgentTitle != "" || config.AgentWorkdir != "") {
		return fmt.Errorf("%w: global configuration must not contain agent metadata", ErrValidation)
	}
	if len(config.Messages) > maxMessagesPerScope {
		return fmt.Errorf("%w: message count %d exceeds limit %d", ErrValidation, len(config.Messages), maxMessagesPerScope)
	}
	seen := make(map[string]struct{}, len(config.Messages))
	for i := range config.Messages {
		item := &config.Messages[i]
		if !utf8.ValidString(item.Name) || !utf8.ValidString(item.Content) {
			return fmt.Errorf("%w: message at index %d contains invalid UTF-8", ErrValidation, i)
		}
		if strings.TrimSpace(item.Content) == "" {
			return fmt.Errorf("%w: message at index %d content is empty", ErrValidation, i)
		}
		if len([]byte(item.Content)) > maxContentBytes {
			return fmt.Errorf("%w: message at index %d content size %d bytes exceeds limit %d bytes", ErrValidation, i, len([]byte(item.Content)), maxContentBytes)
		}
		if utf8.RuneCountInString(item.Name) > maxNameRunes {
			return fmt.Errorf("%w: message at index %d name length %d characters exceeds limit %d", ErrValidation, i, utf8.RuneCountInString(item.Name), maxNameRunes)
		}
		item.Name = strings.TrimSpace(item.Name)
		item.AIProviderID = strings.TrimSpace(item.AIProviderID)
		item.ModelID = strings.TrimSpace(item.ModelID)
		item.ThoughtLevel = strings.TrimSpace(item.ThoughtLevel)
		if strings.TrimSpace(item.ID) == "" {
			if !generateIDs {
				return fmt.Errorf("%w: message at index %d id is empty", ErrValidation, i)
			}
			item.ID = "preset-" + uuid.NewString()
		}
		if strings.ContainsAny(item.ID, "/\\") || strings.Contains(item.ID, "..") {
			return fmt.Errorf("%w: message at index %d has invalid id %q", ErrValidation, i, item.ID)
		}
		if _, exists := seen[item.ID]; exists {
			return fmt.Errorf("%w: message id %q is duplicated", ErrValidation, item.ID)
		}
		seen[item.ID] = struct{}{}
	}
	if config.Messages == nil {
		config.Messages = []model.MessagePreset{}
	}
	return nil
}

func (s *serviceImpl) validateStored(stored *repository.StoredMessagePresetConfig, global bool, agentID string) error {
	if err := validateAndNormalize(stored.Config, global, false); err != nil {
		return fmt.Errorf("validate message preset configuration %s: %w", stored.File, err)
	}
	if !global && stored.Revision != "missing" && stored.Config.AgentID != agentID {
		return fmt.Errorf("validate message preset configuration %s: agentId %q does not match file agent id %q", stored.File, stored.Config.AgentID, agentID)
	}
	return nil
}

func (s *serviceImpl) GetGlobal() (*model.MessagePresetScopeResponse, error) {
	stored, err := s.repo.GetGlobal()
	if err != nil {
		return nil, err
	}
	if err := s.validateStored(stored, true, ""); err != nil {
		return nil, err
	}
	return responseFromStored(stored), nil
}

func (s *serviceImpl) GetAgent(agentID string) (*model.MessagePresetScopeResponse, error) {
	ws, ok := s.agents.Find(agentID)
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrNotFound, agentID)
	}
	stored, err := s.repo.GetAgent(agentID)
	if err != nil {
		return nil, err
	}
	if stored.Revision == "missing" {
		stored.Config.AgentID = ws.ID
		stored.Config.AgentTitle = ws.Title
		stored.Config.AgentWorkdir = ws.Workdir
	}
	if err := s.validateStored(stored, false, agentID); err != nil {
		return nil, err
	}
	return responseFromStored(stored), nil
}

func (s *serviceImpl) GetEffective(agentID string) (*model.EffectiveMessagePresetsResponse, error) {
	if _, ok := s.agents.Find(agentID); !ok {
		return nil, fmt.Errorf("%w: %s", ErrNotFound, agentID)
	}
	result := &model.EffectiveMessagePresetsResponse{
		Code: 0, AgentID: agentID,
		Project: []model.MessagePreset{}, Global: []model.MessagePreset{},
	}
	project, projectErr := s.repo.GetAgent(agentID)
	if projectErr == nil {
		projectErr = s.validateStored(project, false, agentID)
	}
	if projectErr != nil {
		file, _ := typepath.AgentMessagePresetsFile(agentID)
		if project != nil {
			file = project.File
		}
		result.Errors = append(result.Errors, model.MessagePresetLoadError{Scope: "project", File: file, Error: projectErr.Error()})
	} else {
		result.Project = cloneMessages(project.Config.Messages)
	}
	global, globalErr := s.repo.GetGlobal()
	if globalErr == nil {
		globalErr = s.validateStored(global, true, "")
	}
	if globalErr != nil {
		file, _ := typepath.GlobalMessagePresetsFile()
		if global != nil {
			file = global.File
		}
		result.Errors = append(result.Errors, model.MessagePresetLoadError{Scope: "global", File: file, Error: globalErr.Error()})
	} else {
		result.Global = cloneMessages(global.Config.Messages)
	}
	return result, nil
}

func (s *serviceImpl) SaveGlobal(req model.SaveMessagePresetScopeRequest) (*model.MessagePresetScopeResponse, error) {
	config := &model.MessagePresetConfig{SchemaVersion: model.MessagePresetSchemaVersion, Messages: cloneMessages(req.Messages)}
	if err := validateAndNormalize(config, true, true); err != nil {
		return nil, err
	}
	stored, err := s.repo.SaveGlobal(req.Revision, config)
	if err != nil {
		return nil, err
	}
	return responseFromStored(stored), nil
}

func (s *serviceImpl) SaveAgent(agentID string, req model.SaveMessagePresetScopeRequest) (*model.MessagePresetScopeResponse, error) {
	ws, ok := s.agents.Find(agentID)
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrNotFound, agentID)
	}
	config := &model.MessagePresetConfig{
		SchemaVersion: model.MessagePresetSchemaVersion, AgentID: ws.ID,
		AgentTitle: ws.Title, AgentWorkdir: ws.Workdir, Messages: cloneMessages(req.Messages),
	}
	if err := validateAndNormalize(config, false, true); err != nil {
		return nil, err
	}
	stored, err := s.repo.SaveAgent(agentID, req.Revision, config)
	if err != nil {
		return nil, err
	}
	if stored.Revision == "missing" {
		stored.Config.AgentID = ws.ID
		stored.Config.AgentTitle = ws.Title
		stored.Config.AgentWorkdir = ws.Workdir
	}
	return responseFromStored(stored), nil
}

func (s *serviceImpl) ListOrphans() (*model.ListOrphanMessagePresetsResponse, error) {
	files, err := s.repo.ListAgentFiles()
	if err != nil {
		return nil, err
	}
	result := &model.ListOrphanMessagePresetsResponse{Code: 0, Configs: []model.OrphanMessagePreset{}}
	for _, file := range files {
		agentID := strings.TrimSuffix(filepath.Base(file), filepath.Ext(file))
		if _, ok := s.agents.Find(agentID); ok {
			continue
		}
		stored, loadErr := s.repo.GetAgent(agentID)
		if loadErr == nil {
			loadErr = s.validateStored(stored, false, agentID)
		}
		if loadErr != nil {
			result.Errors = append(result.Errors, model.MessagePresetLoadError{Scope: "orphan", File: file, Error: loadErr.Error()})
			continue
		}
		result.Configs = append(result.Configs, model.OrphanMessagePreset{Revision: stored.Revision, Config: *stored.Config})
	}
	return result, nil
}

func (s *serviceImpl) DeleteOrphan(agentID, revision string) error {
	if _, ok := s.agents.Find(agentID); ok {
		return fmt.Errorf("%w: agent %q still exists; only unbound configurations can be deleted", ErrConflict, agentID)
	}
	return s.repo.DeleteAgent(agentID, revision)
}

func (s *serviceImpl) RebindOrphan(sourceAgentID string, req model.RebindMessagePresetRequest) error {
	if _, ok := s.agents.Find(sourceAgentID); ok {
		return fmt.Errorf("%w: agent %q still exists; its configuration is not unbound", ErrConflict, sourceAgentID)
	}
	target, ok := s.agents.Find(req.TargetAgentID)
	if !ok {
		return fmt.Errorf("%w: target agent %s", ErrNotFound, req.TargetAgentID)
	}
	stored, err := s.repo.GetAgent(sourceAgentID)
	if err != nil {
		return err
	}
	if err := s.validateStored(stored, false, sourceAgentID); err != nil {
		return err
	}
	config := *stored.Config
	config.Messages = cloneMessages(stored.Config.Messages)
	config.AgentID = target.ID
	config.AgentTitle = target.Title
	config.AgentWorkdir = target.Workdir
	return s.repo.RebindAgent(sourceAgentID, target.ID, req.Revision, &config)
}
