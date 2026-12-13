package job

import (
	"errors"
	"os"
	"testing"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

func TestStartupSweepsDurableDeletedJob(t *testing.T) {
	t.Setenv("LOCAL_MEMORY", t.TempDir())

	firstAPI, err := NewService()
	if err != nil {
		t.Fatalf("create initial job service: %v", err)
	}
	first := firstAPI.(*serviceImpl)
	job := model.NewJob(t.TempDir(), "agent-delete-test")
	job.ID = "job-delete-recovery"
	if err := first.Create(job); err != nil {
		t.Fatalf("create job: %v", err)
	}
	if err := first.MarkDeleted(job.ID); err != nil {
		t.Fatalf("persist deleted tombstone: %v", err)
	}

	jobDir := typepath.LocalJobDir(job.ID)
	if _, err := os.Stat(jobDir); err != nil {
		t.Fatalf("job dir must remain before restart sweep: %v", err)
	}

	restarted, err := NewService()
	if err != nil {
		t.Fatalf("restart job service: %v", err)
	}
	if _, ok := restarted.Get(job.ID); ok {
		t.Fatal("deleted job became visible after restart")
	}
	if _, err := os.Stat(jobDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("startup did not remove tombstoned job directory: %v", err)
	}
}
