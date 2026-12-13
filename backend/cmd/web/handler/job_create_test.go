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
	"github.com/fanlv/quartet/backend/services/agent"
	jobsvc "github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/types/model"
)

type createJobAgentService struct {
	agent.Catalog
	agent *model.AgentSummary
}

func (s *createJobAgentService) Find(id string) (*model.AgentSummary, bool) {
	if s.agent == nil || s.agent.ID != id {
		return nil, false
	}
	copy := *s.agent
	return &copy, true
}

func (s *createJobAgentService) Summaries() []*model.AgentSummary {
	if s.agent == nil {
		return nil
	}
	copy := *s.agent
	return []*model.AgentSummary{&copy}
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
	agent.RecentDirsService
}

func (createJobRecentDirsService) Add(context.Context, string) error { return nil }

func TestJobCreateHTTPIdempotency(t *testing.T) {
	t.Setenv("LOCAL_MEMORY", t.TempDir())
	ws := &model.AgentSummary{ID: "agent-1", Workdir: t.TempDir()}
	agents := &createJobAgentService{agent: ws}
	jobs, err := jobsvc.NewService()
	if err != nil {
		t.Fatalf("job.NewService: %v", err)
	}
	h := &Handler{
		agentService:      agents,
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
		AgentID:         ws.ID,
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
	listed, _, _, _ := jobs.ListByAgentPaged(ws.ID, "", 10, false)
	if len(listed) != 1 || listed[0].ID != jobID {
		t.Fatalf("listed Jobs = %+v, want only %q", listed, jobID)
	}
}

func TestCreateJobPersistsInitialInteractiveConfiguration(t *testing.T) {
	workdir := t.TempDir()
	jobService := &captureCreateJobService{}
	h := &Handler{
		agentService: &createJobAgentService{agent: &model.AgentSummary{
			ID:      "agent-ios",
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
		AgentID:         "agent-ios",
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
