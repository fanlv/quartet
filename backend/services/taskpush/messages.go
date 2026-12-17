package taskpush

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/fanlv/sophia/backend/pkg/logger"
	"github.com/fanlv/sophia/backend/repository"
	"github.com/fanlv/sophia/backend/types/model"
	"github.com/google/uuid"
)

var (
	ErrInvalidMessage  = errors.New("invalid push message")
	ErrMessageConflict = errors.New("push message idempotency key already used with different content")
)

const messagePageSize = 50

func (s *Service) SendMessage(userID string, req model.PushMessageSendRequest) (model.PushMessageSendResponse, error) {
	if err := s.messageArchiveError(); err != nil {
		return model.PushMessageSendResponse{}, err
	}
	if strings.TrimSpace(req.Content) == "" {
		return model.PushMessageSendResponse{}, fmt.Errorf("%w: content is required", ErrInvalidMessage)
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	id := uuid.New()
	if key := strings.TrimSpace(req.IdempotencyKey); key != "" {
		id = uuid.NewSHA1(uuid.NameSpaceURL, []byte("quartet/push/messages\x00"+userID+"\x00"+key))
	}
	title := strings.TrimSpace(req.Title)
	fingerprint := sha256.New()
	fmt.Fprintf(fingerprint, "%d:%s", len(title), title)
	fingerprint.Write([]byte(req.Content))
	digest := hex.EncodeToString(fingerprint.Sum(nil))

	alert := messageAlert(id.String(), title, req.Content)
	if title == "" {
		title = alert.Title
	}
	record, err := s.messages.Store(repository.PushMessageRecord{
		PushMessageSummary: model.PushMessageSummary{ID: id.String(), Title: title, CreatedAt: time.Now().UnixMilli()},
		UserID:             userID, Fingerprint: digest, AlertTitle: alert.Title, AlertBody: alert.Body,
	}, req.Content)
	if err != nil {
		return model.PushMessageSendResponse{}, err
	}
	if record.Fingerprint != digest {
		return model.PushMessageSendResponse{}, ErrMessageConflict
	}

	response := model.PushMessageSendResponse{PushMessageSummary: record.PushMessageSummary}
	if s.repoErr != nil {
		return response, fmt.Errorf("message %s is saved, but the APNs queue is unavailable: %w", record.ID, s.repoErr)
	}
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	runtime := s.runtime.Load()
	now := time.Now().UTC()
	event := messageEvent(*record)
	if !s.available(runtime) || !runtime.accepts(event, now) {
		return response, nil
	}
	if err := s.repo.Update(func(state *model.PushState) bool {
		dispatch, exists := state.Dispatches[event.ID]
		if !exists {
			dispatch = newDispatch(state.Devices, runtime.client.config, event, now)
			state.Dispatches[event.ID] = dispatch
		}
		response.QueuedDevices = len(dispatch.Deliveries)
		return !exists
	}); err != nil {
		return response, fmt.Errorf("message %s is saved, but APNs queueing failed: %w", record.ID, err)
	}
	s.notifyWorker()
	return response, nil
}

func (s *Service) ListMessages(ctx context.Context, userID, cursor string, unreadOnly bool) (model.PushMessagePage, error) {
	if err := s.messageArchiveError(); err != nil {
		return model.PushMessagePage{}, err
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	records, err := s.messages.List(ctx, userID)
	if err != nil {
		return model.PushMessagePage{}, err
	}
	slices.SortFunc(records, func(a, b repository.PushMessageRecord) int {
		return compareMessageOrder(a.PushMessageSummary, b.PushMessageSummary)
	})
	if timestamp, id, ok := strings.Cut(cursor, ":"); ok {
		createdAt, parsed := strconv.ParseInt(timestamp, 10, 64)
		messageID, idErr := uuid.Parse(id)
		if parsed != nil || idErr != nil || messageID.String() != id {
			return model.PushMessagePage{}, fmt.Errorf("%w: invalid cursor", ErrInvalidMessage)
		}
		anchor := model.PushMessageSummary{ID: id, CreatedAt: createdAt}
		index, exists := slices.BinarySearchFunc(records, anchor, func(record repository.PushMessageRecord, key model.PushMessageSummary) int {
			return compareMessageOrder(record.PushMessageSummary, key)
		})
		if exists {
			index++
		}
		records = records[index:]
	} else if cursor != "" {
		// Older clients can still continue from a UUID issued before the
		// archive supported deletion.
		index := slices.IndexFunc(records, func(record repository.PushMessageRecord) bool { return record.ID == cursor })
		if index < 0 {
			return model.PushMessagePage{}, fmt.Errorf("%w: unknown cursor", ErrInvalidMessage)
		}
		records = records[index+1:]
	}
	page := model.PushMessagePage{Messages: make([]model.PushMessageSummary, 0, min(messagePageSize, len(records)))}
	for _, record := range records {
		if unreadOnly && record.ReadAt != 0 {
			continue
		}
		if len(page.Messages) == messagePageSize {
			last := page.Messages[len(page.Messages)-1]
			page.NextCursor = strconv.FormatInt(last.CreatedAt, 10) + ":" + last.ID
			break
		}
		page.Messages = append(page.Messages, record.PushMessageSummary)
	}
	return page, nil
}

func compareMessageOrder(a, b model.PushMessageSummary) int {
	if a.CreatedAt > b.CreatedAt {
		return -1
	}
	if a.CreatedAt < b.CreatedAt {
		return 1
	}
	return strings.Compare(b.ID, a.ID)
}

func (s *Service) GetMessage(userID, id string) (model.PushMessage, error) {
	if err := s.messageArchiveError(); err != nil {
		return model.PushMessage{}, err
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	record, err := s.messages.Record(userID, id)
	if err != nil {
		return model.PushMessage{}, err
	}
	content, err := s.messages.Content(userID, id)
	if err != nil {
		return model.PushMessage{}, err
	}
	return model.PushMessage{PushMessageSummary: record.PushMessageSummary, Content: string(content)}, nil
}

// OpenSharedMessage checks the archived version before opening the immutable
// body. The read lock keeps cleanup from replacing the article between the two.
func (s *Service) OpenSharedMessage(target model.PushMessageShareTarget) (*os.File, string, error) {
	if err := s.messageArchiveError(); err != nil {
		return nil, "", err
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	record, err := s.messages.Record(target.UserID, target.ID)
	if err != nil {
		return nil, "", err
	}
	if record.UserID != target.UserID || record.ID != target.ID || record.CreatedAt != target.CreatedAt {
		return nil, "", os.ErrNotExist
	}
	body, err := s.messages.OpenContent(target.UserID, target.ID)
	return body, record.Title, err
}

func (s *Service) MarkMessageRead(userID, id string, read model.PushMessageReadRequest) (int64, error) {
	if err := s.messageArchiveError(); err != nil {
		return 0, err
	}
	if read.CreatedAt <= 0 || read.ReadAt <= 0 {
		return 0, fmt.Errorf("%w: createdAt and readAt must be positive millisecond timestamps", ErrInvalidMessage)
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	return s.messages.MarkRead(userID, id, read)
}

func (s *Service) messageArchiveError() error {
	if s == nil {
		return ErrUnavailable
	}
	return s.messagesErr
}

func messageEvent(record repository.PushMessageRecord) model.TaskPushEvent {
	return model.TaskPushEvent{ID: record.ID, UserID: record.UserID, MessageID: record.ID, FinishedAt: record.CreatedAt}
}

func (s *Service) recoverMessages(ctx context.Context) {
	if !s.Available() || s.messages == nil {
		return
	}
	s.messagesMu.RLock()
	defer s.messagesMu.RUnlock()
	records, err := s.messages.Recent(ctx, time.Now().Add(-model.TaskPushLifetime))
	if err != nil {
		logger.Warnf(ctx, "[apns] recover push messages: %v", err)
		return
	}
	for _, record := range records {
		s.Observe(messageEvent(record))
	}
}

func (s *Service) deliveryPayload(item deliveryItem) (apnsPayload, error) {
	event := item.event
	if event.MessageID == "" {
		title, exists := s.lookupJobTitle(event.JobID)
		if !exists {
			return apnsPayload{}, errors.New("task is no longer available")
		}
		return taskPayload(event, title, item.device), nil
	}
	if err := s.messageArchiveError(); err != nil {
		return apnsPayload{}, err
	}
	record, err := s.messages.Record(event.UserID, event.MessageID)
	if err != nil {
		return apnsPayload{}, err
	}
	if record.CreatedAt != event.FinishedAt {
		return apnsPayload{}, errors.New("push message no longer matches this delivery")
	}
	return messagePayload(item.device.ID, event.MessageID, apnsAlert{Title: record.AlertTitle, Body: record.AlertBody}), nil
}
