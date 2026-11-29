package repository

import (
	"errors"
	"maps"
	"os"
	"path/filepath"
	"sync"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

type TaskPushRepo struct {
	mu    sync.Mutex
	file  string
	state model.PushState
}

func NewTaskPushRepo() (*TaskPushRepo, error) {
	dir, err := typepath.TaskPushStateDir()
	if err != nil {
		return nil, err
	}
	file := filepath.Join(dir, "state.json")
	state, err := readJSONFile[model.PushState](file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if state == nil {
		state = &model.PushState{}
	}
	if state.Devices == nil {
		state.Devices = make(map[string]model.PushDevice)
	}
	if state.Dispatches == nil {
		state.Dispatches = make(map[string]model.PushDispatch)
	}
	return &TaskPushRepo{file: file, state: *state}, nil
}

func (r *TaskPushRepo) Snapshot() model.PushState {
	r.mu.Lock()
	defer r.mu.Unlock()
	return clonePushState(r.state)
}

// Update commits device and delivery changes together so a restart sees the
// same bindings and queued destinations that the worker saw.
func (r *TaskPushRepo) Update(mutate func(*model.PushState) bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	next := clonePushState(r.state)
	if !mutate(&next) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(r.file), 0o700); err != nil {
		return err
	}
	if err := writeJSONFile(r.file, next, 0o600); err != nil {
		return err
	}
	r.state = next
	return nil
}

func clonePushState(state model.PushState) model.PushState {
	state.Devices = maps.Clone(state.Devices)
	state.Dispatches = maps.Clone(state.Dispatches)
	for id, dispatch := range state.Dispatches {
		dispatch.Deliveries = maps.Clone(dispatch.Deliveries)
		state.Dispatches[id] = dispatch
	}
	return state
}
