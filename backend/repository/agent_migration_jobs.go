package repository

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"

	"github.com/fanlv/quartet/backend/types/model"
)

func migrateJobExecutionMetadata(dir string, record map[string]any, legacyID string) (bool, error) {
	raw, err := json.Marshal(record)
	if err != nil {
		return false, err
	}
	var job struct {
		model.Job
		CreationPayloadHash string `json:"creationPayloadHash"`
	}
	if err := model.UnmarshalProviderJSON(raw, &job); err != nil {
		return false, err
	}
	legacyWorkdir := job.Workdir
	changed := false
	if job.Workdir == "" {
		workdir, err := recordedWorkdir(dir, &job.Job)
		if err != nil {
			return false, err
		}
		if workdir != "" {
			record["workdir"] = workdir
			changed = true
		}
	}
	if legacyID == "" || job.Mode != model.JobModeInteractive || job.CreationPayloadHash == "" {
		return changed, nil
	}
	for _, modelID := range []string{job.FirstModelID, ""} {
		req := model.CreateJobRequest{
			ModelID: modelID, AIProviderType: job.InitialAIProviderID, Mode: job.Mode, Workdir: legacyWorkdir,
			ACPMode: job.InitialACPMode, ACPThoughtLevel: job.InitialACPThoughtLevel,
			AgentID: legacyID, GroupChat: job.GroupChat,
		}
		data, err := model.InteractiveJobCreationFingerprint(&req)
		if err != nil {
			return false, err
		}
		sum := sha256.Sum256(bytes.Replace(data, []byte(`"agentId":`), []byte(`"workspaceId":`), 1))
		if hex.EncodeToString(sum[:]) != job.CreationPayloadHash {
			continue
		}
		req.AgentID, _ = record["agentId"].(string)
		if workdir, ok := record["workdir"].(string); ok {
			req.Workdir = workdir
		}
		hash, err := model.InteractiveJobCreationHash(&req)
		if err != nil {
			return false, err
		}
		record["creationPayloadHash"] = hash
		return true, nil
	}
	return changed, nil
}

func recordedWorkdir(dir string, job *model.Job) (string, error) {
	if job.Mode == model.JobModeGraph {
		run, err := readJSONFile[model.GraphRun](filepath.Join(dir, "graph_run", "run.json"))
		if err == nil && run.BaseSnapshot.Config.Workdir != "" {
			return run.BaseSnapshot.Config.Workdir, nil
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	for _, id := range slices.Backward(job.SessionIDs) {
		if err := validateID(id); err != nil {
			return "", err
		}
		session, err := readJSONFile[model.Session](filepath.Join(dir, "sessions", id, ".meta", "meta.json"))
		if err == nil && session.Workdir != "" {
			return session.Workdir, nil
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	return "", nil
}
