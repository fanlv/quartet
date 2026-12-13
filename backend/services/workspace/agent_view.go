package workspace

import (
	"errors"
	"fmt"
	"path/filepath"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/agent"
	"github.com/fanlv/quartet/backend/types/model"
)

// AgentBackedService presents the Agent scopes to Job, GraphRun, IM, and
// existing workspace clients. IDs continue to locate the original Job data.
type AgentBackedService struct {
	agents *agent.Service
}

func NewAgentBackedService(agents *agent.Service) Service {
	return &AgentBackedService{agents: agents}
}

func DefaultWorkdir() string { return resolveDefaultWorkdir() }

func (s *AgentBackedService) DefaultWorkdir() string { return resolveDefaultWorkdir() }

func (s *AgentBackedService) GitBranch(dir string) string {
	if !filepath.IsAbs(dir) {
		return ""
	}
	return resolveGitBranch(dir)
}

func (s *AgentBackedService) Revision() uint64 { return s.agents.Revision() }

func (s *AgentBackedService) EnsureDefault() error {
	_, err := s.agents.Get(agent.MainID)
	return err
}

func (s *AgentBackedService) Get(id string) (*model.Workspace, bool) {
	entry, err := s.agents.Get(id)
	if err != nil {
		if !errors.Is(err, agent.ErrNotFound) {
			logger.Error("[Agent] resolve scope %q: %v", id, err)
		}
		return nil, false
	}
	return entry.Workspace(), true
}

func (s *AgentBackedService) List() []*model.Workspace {
	entries, _ := s.agents.List()
	scopes := make([]*model.Workspace, 0, len(entries))
	for _, entry := range entries {
		scopes = append(scopes, entry.Workspace())
	}
	return scopes
}

func (s *AgentBackedService) JobStorageIDs() ([]string, error) { return s.agents.DirectoryIDs() }

func (s *AgentBackedService) TrustedFileWorkspaceRoots() []string {
	roots, err := s.agents.LocalRoots()
	if err != nil {
		logger.Error("[Agent] local directory roots: %v", err)
	}
	return roots
}

func (s *AgentBackedService) Create(ws *model.Workspace) error {
	entry, err := s.agents.CreateFromWorkspace(ws, model.AgentSettingsRequest{})
	if err == nil {
		*ws = *entry.Workspace()
	}
	return err
}

func (s *AgentBackedService) Patch(id string, version uint64, patch Patch) (*model.Workspace, error) {
	entry, err := s.agents.Update(id, model.AgentSettingsRequest{
		ExpectedVersion: version, Title: patch.Title, Description: patch.Description,
		Workdir: patch.Workdir, DefaultAIProvider: patch.DefaultAIProvider, DefaultModel: patch.DefaultModel,
	})
	if errors.Is(err, agent.ErrConflict) {
		return nil, fmt.Errorf("%w: %s", ErrVersionConflict, err)
	}
	if err != nil {
		return nil, err
	}
	return entry.Workspace(), nil
}

// Agent choices are kept even when a Provider becomes unavailable. Users can
// select an available Provider for the next message or reconfigure the Agent.
func (s *AgentBackedService) ClearAIProviderDefaults(string) error { return nil }

func (s *AgentBackedService) MarkDeleted(id string) error { return s.agents.Delete(id) }
func (s *AgentBackedService) Delete(id string) error      { return s.agents.Delete(id) }

func (s *AgentBackedService) SetFavorite(id string, favorite bool) (*model.Workspace, error) {
	entry, err := s.agents.SetFavorite(id, favorite)
	if err != nil {
		return nil, err
	}
	return entry.Workspace(), nil
}

func (s *AgentBackedService) Reorder(ids []string) error { return s.agents.Reorder(ids) }

func (s *AgentBackedService) RegenerateAllColors() ([]*model.Workspace, error) {
	if err := s.agents.RegenerateColors(); err != nil {
		return nil, err
	}
	return s.List(), nil
}
