package session

import (
	"context"

	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/chatmessage"
)

// TranscriptStore exposes session transcript operations to application
// adapters while keeping repository construction inside the service layer.
type TranscriptStore interface {
	Load(ctx context.Context, workspaceID, jobID, sessionID string) ([]*chatmessage.Message, error)
	LoadPage(ctx context.Context, workspaceID, jobID, sessionID string, beforeOffset, boundaryEndOffset int64, boundaryHash string, limit int) (*repository.MessagePage, error)
	Append(ctx context.Context, workspaceID, jobID, sessionID string, messages []*chatmessage.Message) error
}

type transcriptStore struct{}

func NewTranscriptStore() TranscriptStore {
	return transcriptStore{}
}

func (transcriptStore) Load(
	ctx context.Context,
	workspaceID, jobID, sessionID string,
) ([]*chatmessage.Message, error) {
	repo, err := repository.NewChatContextRepo(workspaceID, jobID, sessionID)
	if err != nil {
		return nil, err
	}
	return repo.LoadAllMessages(ctx)
}

func (transcriptStore) LoadPage(
	ctx context.Context, workspaceID, jobID, sessionID string,
	beforeOffset, boundaryEndOffset int64, boundaryHash string, limit int,
) (*repository.MessagePage, error) {
	repo, err := repository.NewChatContextRepo(workspaceID, jobID, sessionID)
	if err != nil {
		return nil, err
	}
	return repo.LoadMessagePage(ctx, beforeOffset, boundaryEndOffset, boundaryHash, limit)
}

func (transcriptStore) Append(
	ctx context.Context,
	workspaceID, jobID, sessionID string,
	messages []*chatmessage.Message,
) error {
	repo, err := repository.NewChatContextRepo(workspaceID, jobID, sessionID)
	if err != nil {
		return err
	}
	return repo.AppendMessages(ctx, messages)
}
