package repository

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/path"
)

// AgentProxyState is private to the backend. The settings API uses the
// redacted status types in model instead of serializing this state.
type AgentProxyState struct {
	Version       string                   `json:"version,omitempty"`
	Port          int                      `json:"port,omitempty"`
	Enabled       bool                     `json:"enabled,omitempty"`
	Source        string                   `json:"source,omitempty"`
	WarpPort      int                      `json:"warp_port,omitempty"`
	Selection     *AgentProxySelection     `json:"selection,omitempty"`
	Subscriptions []AgentProxySubscription `json:"subscriptions,omitempty"`
}

type AgentProxySelection struct {
	SubscriptionID string         `json:"subscription_id"`
	Node           AgentProxyNode `json:"node"`
}

type AgentProxySubscription struct {
	ID        string                             `json:"id"`
	Name      string                             `json:"name"`
	URL       string                             `json:"url"`
	UpdatedAt time.Time                          `json:"updated_at"`
	Quota     *model.AgentProxySubscriptionQuota `json:"quota,omitempty"`
	Nodes     []AgentProxyNode                   `json:"nodes"`
	Issues    []string                           `json:"issues,omitempty"`
	Changes   model.AgentProxyChanges            `json:"changes"`
	Error     string                             `json:"error,omitempty"`
}

type AgentProxyNode struct {
	ID       string                `json:"id"`
	Name     string                `json:"name"`
	Revision string                `json:"revision"`
	Options  map[string]any        `json:"options"`
	Test     *model.AgentProxyTest `json:"test,omitempty"`
}

type AgentProxyRepo struct {
	Dir string
}

func NewAgentProxyRepo() (AgentProxyRepo, error) {
	root, err := path.QuartetSecretsDir()
	if err != nil {
		return AgentProxyRepo{}, err
	}
	return AgentProxyRepo{Dir: filepath.Join(root, "agent-proxy")}, nil
}

func (r AgentProxyRepo) Prepare() error {
	if err := os.MkdirAll(r.Dir, 0700); err != nil {
		return fmt.Errorf("create private proxy directory: %w", err)
	}
	return os.Chmod(r.Dir, 0700)
}

func (r AgentProxyRepo) Load() (AgentProxyState, error) {
	var state AgentProxyState
	data, err := os.ReadFile(filepath.Join(r.Dir, "settings.json"))
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, fmt.Errorf("read proxy settings: %w", err)
	}
	if err := json.Unmarshal(data, &state); err != nil {
		// Unmarshal errors can include unexpected values from credential fields.
		return AgentProxyState{}, errors.New("proxy settings contain invalid JSON or an invalid field")
	}
	return state, nil
}

func (r AgentProxyRepo) Save(state AgentProxyState) error {
	if err := r.Prepare(); err != nil {
		return err
	}
	data, err := json.Marshal(state)
	if err != nil {
		return fmt.Errorf("encode proxy settings: %w", err)
	}
	return AtomicWriteFile(filepath.Join(r.Dir, "settings.json"), data, 0600)
}
