package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/cloudwego/hertz/pkg/common/config"
	"github.com/cloudwego/hertz/pkg/common/ut"
	"github.com/cloudwego/hertz/pkg/route"
	jobsvc "github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/services/workspace"
	"github.com/fanlv/quartet/backend/types/model"
)

type createJobWorkspaceService struct {
	workspace.Service
	workspace *model.Workspace
}

func (s *createJobWorkspaceService) Get(id string) (*model.Workspace, bool) {
	if s.workspace == nil || s.workspace.ID != id {
		return nil, false
	}
	copy := *s.workspace
	return &copy, true
}

func (s *createJobWorkspaceService) List() []*model.Workspace {
	if s.workspace == nil {
		return nil
	}
	copy := *s.workspace
	return []*model.Workspace{&copy}
}

type captureCreateJobService struct {
	jobsvc.Service
	created *model.Job
}

func (s *captureCreateJobService) Create(job *model.Job) error {
	s.created = job.DeepCopy()
	return nil
}

type createJobRecentDirsService struct {
	workspace.RecentDirsService
}

func (createJobRecentDirsService) Add(context.Context, string) error { return nil }

func TestJobCreateHTTPIdempotency(t *testing.T) {
	t.Setenv("LOCAL_MEMORY", t.TempDir())
	ws := &model.Workspace{ID: "ws-1", Workdir: t.TempDir()}
	workspaces := &createJobWorkspaceService{workspace: ws}
	jobs, err := jobsvc.NewService(workspaces)
	if err != nil {
		t.Fatalf("job.NewService: %v", err)
	}
	h := &Handler{
		workspaceService:  workspaces,
		jobService:        jobs,
		recentDirsService: createJobRecentDirsService{},
	}
	engine := route.NewEngine(config.NewOptions(nil))
	engine.POST("/api/v1/job/create", h.JobCreate)
	req := model.CreateJobRequest{
		ClientMessageID: commandActionClientMessageID("source-job", "command-client-http"),
		AIProviderType:  "claude",
		ModelID:         "sonnet",
		Mode:            model.JobModeInteractive,
		WorkspaceID:     ws.ID,
		Workdir:         ws.Workdir,
	}
	perform := func(req model.CreateJobRequest, wantStatus int) []byte {
		t.Helper()
		body, err := json.Marshal(req)
		if err != nil {
			t.Fatalf("encode request: %v", err)
		}
		recorder := ut.PerformRequest(engine, http.MethodPost, "/api/v1/job/create",
			&ut.Body{Body: bytes.NewReader(body), Len: len(body)},
			ut.Header{Key: "Content-Type", Value: "application/json"})
		resp := recorder.Result()
		if resp.StatusCode() != wantStatus {
			t.Fatalf("status=%d, want %d; body=%s", resp.StatusCode(), wantStatus, resp.Body())
		}
		return resp.Body()
	}

	var jobID string
	for _, wantStatus := range []string{"created", "duplicate"} {
		body := perform(req, http.StatusOK)
		var result model.CreateJobResponse
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatalf("decode response %s: %v", body, err)
		}
		if result.Status != wantStatus || result.JobID == "" {
			t.Fatalf("response = %s, want status %q and non-empty jobId", body, wantStatus)
		}
		if jobID != "" && result.JobID != jobID {
			t.Fatalf("retry jobId=%q, want original %q", result.JobID, jobID)
		}
		jobID = result.JobID
	}

	req.ModelID = "opus"
	perform(req, http.StatusConflict)
	listed, _, _, _ := jobs.ListByWorkspacePaged(ws.ID, "", 10, false)
	if len(listed) != 1 || listed[0].ID != jobID {
		t.Fatalf("listed Jobs = %+v, want only %q", listed, jobID)
	}
}

func TestCreateJobPersistsInitialInteractiveConfiguration(t *testing.T) {
	workdir := t.TempDir()
	jobService := &captureCreateJobService{}
	h := &Handler{
		workspaceService: &createJobWorkspaceService{workspace: &model.Workspace{
			ID:      "ws-ios",
			Workdir: workdir,
		}},
		jobService:        jobService,
		recentDirsService: createJobRecentDirsService{},
	}
	req := &model.CreateJobRequest{
		AIProviderType:  "claude",
		ModelID:         "claude-sonnet",
		ACPMode:         "plan",
		ACPThoughtLevel: "high",
		Mode:            model.JobModeInteractive,
		WorkspaceID:     "ws-ios",
		Workdir:         workdir,
	}

	created, _, err := h.createJobIdempotent(context.Background(), req)
	if err != nil {
		t.Fatalf("createJob failed: %v", err)
	}
	for name, values := range map[string][2]string{
		"aiProvider":    {created.InitialAIProviderID, req.AIProviderType},
		"model":         {created.FirstModelID, req.ModelID},
		"mode":          {created.InitialACPMode, req.ACPMode},
		"thought level": {created.InitialACPThoughtLevel, req.ACPThoughtLevel},
	} {
		if values[0] != values[1] {
			t.Errorf("%s = %q, want %q", name, values[0], values[1])
		}
	}
	if jobService.created == nil {
		t.Fatal("job service did not receive the new Job")
	}
	if jobService.created.InitialAIProviderID != req.AIProviderType || jobService.created.FirstModelID != req.ModelID {
		t.Fatalf("persisted Job lost initial configuration: %+v", jobService.created)
	}
}
