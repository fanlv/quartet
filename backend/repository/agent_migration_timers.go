package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
)

type legacyWorkflowConfig struct {
	Nodes        []model.GraphNode      `json:"nodes"`
	Edges        []model.GraphEdge      `json:"edges"`
	Variables    map[string]string      `json:"variables,omitempty"`
	DisabledVars []string               `json:"disabledVars,omitempty"`
	Canvas       model.GraphCanvasState `json:"canvas,omitempty"`
	RunConfig    model.GraphRunConfig   `json:"runConfig,omitempty"`
	WorkspaceID  string                 `json:"workspaceId,omitempty"`
	Workdir      string                 `json:"workdir,omitempty"`
}

type legacyWorkflow struct {
	ID          string                  `json:"id"`
	WorkspaceID string                  `json:"workspaceId,omitempty"`
	Name        string                  `json:"name"`
	Description string                  `json:"description,omitempty"`
	Type        model.GraphWorkflowType `json:"type,omitempty"`
	Config      legacyWorkflowConfig    `json:"config"`
	CreatedAt   time.Time               `json:"createdAt"`
	UpdatedAt   time.Time               `json:"updatedAt"`
	Deleted     bool                    `json:"deleted,omitempty"`
}

func migrateWorkflowRecord(record any, agents *AgentRepo) (bool, error) {
	workflow, ok := record.(map[string]any)
	if !ok {
		return migrateAgentRecord(record)
	}
	config, _ := workflow["config"].(map[string]any)
	oldID, _ := workflow["workspaceId"].(string)
	if oldID == "" {
		oldID, _ = config["workspaceId"].(string)
	}
	if oldID != "" && config != nil {
		if workdir, _ := config["workdir"].(string); workdir == "" {
			binding, err := agents.Directory(migratedAgentID(oldID))
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return false, err
			}
			if binding != nil && binding.Workdir != "" {
				config["workdir"] = binding.Workdir
			}
		}
		delete(workflow, "workspaceId")
		delete(config, "workspaceId")
	}
	changed, err := migrateAgentRecord(record)
	return changed || oldID != "", err
}

func migrateTimerApproval(file, definitions string, record any) (bool, error) {
	ledger, ok := record.(map[string]any)
	if !ok {
		return migrateAgentRecord(record)
	}
	approval, _ := ledger["approval"].(string)
	definition, _ := ledger["definition"].(string)
	approved, _ := ledger["approvedTarget"].(map[string]any)
	if approval == "" || approved == nil {
		return migrateAgentRecord(record)
	}
	task, _ := approved["task"].(map[string]any)
	oldID, _ := task["workspaceId"].(string)
	if oldID == "" || validateID(oldID) != nil {
		return migrateAgentRecord(record)
	}
	raw, err := json.Marshal(approved)
	if err != nil {
		return false, err
	}
	var before struct {
		Task               model.ScheduledTask `json:"task"`
		Workflow           *legacyWorkflow     `json:"workflow,omitempty"`
		AIProviderRevision string              `json:"aiProviderRevision,omitempty"`
	}
	if err := model.UnmarshalProviderJSON(raw, &before); err != nil {
		return false, err
	}
	before.Task.AgentID = oldID
	workflow := any(before.Workflow)
	if saved := before.Workflow; saved != nil && saved.WorkspaceID == "" && saved.Config.WorkspaceID == "" {
		var original model.TimerTarget
		if err := model.UnmarshalProviderJSON(raw, &original); err != nil {
			return false, err
		}
		workflow = original.Workflow
	}
	previous, err := legacyTimerFingerprint(before.Task, workflow, before.AIProviderRevision)
	if err != nil {
		return false, err
	}
	changed, err := migrateAgentRecord(record)
	if err != nil || previous != approval {
		return changed, err
	}
	raw, err = json.Marshal(approved)
	if err != nil {
		return false, err
	}
	var after model.TimerTarget
	if err := model.UnmarshalProviderJSON(raw, &after); err != nil {
		return false, err
	}
	current, err := model.TimerFingerprint(&after)
	if err != nil {
		return false, err
	}
	ledger["approval"] = current
	if definition != "" {
		if err := migrateTimerDefinitionFingerprint(ledger, filepath.Join(definitions, filepath.Base(file)), definition); err != nil {
			return false, err
		}
	}
	return true, nil
}

func migrateTimerDefinitionFingerprint(ledger map[string]any, file, oldFingerprint string) error {
	raw, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var before struct {
		model.ScheduledTask
		WorkspaceID string `json:"workspaceId"`
	}
	if err := model.UnmarshalProviderJSON(raw, &before); err != nil {
		return err
	}
	task := before.ScheduledTask
	if before.WorkspaceID != "" {
		task.AgentID = before.WorkspaceID
	}
	previous, err := legacyTimerFingerprint(task, nil, "")
	if err != nil || previous != oldFingerprint {
		return err
	}
	task.AgentID = migratedAgentID(task.AgentID)
	current, err := model.TimerFingerprint(&model.TimerTarget{Task: task})
	if err != nil {
		return err
	}
	ledger["definition"] = current
	return nil
}

func legacyTimerFingerprint(task model.ScheduledTask, workflow any, providerRevision string) (string, error) {
	data, err := model.MarshalProviderFingerprint(struct {
		Spec                                                       model.TimerSpec
		Cron, WorkflowID, WorkspaceID, Workdir, AIProviderRevision string
		Concurrent, Timeout                                        int
		Workflow                                                   any
	}{task.TimerSpec, task.CronExpr, task.GraphWorkflowID, task.AgentID, task.Workdir, providerRevision, task.MaxConcurrent, task.Timeout, workflow})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}
