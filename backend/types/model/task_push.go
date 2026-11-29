package model

import (
	"context"
	"time"

	"github.com/google/uuid"
)

const TaskPushLifetime = time.Hour

type taskPushActorKey struct{}

func WithTaskPushActor(ctx context.Context, userID string) context.Context {
	return context.WithValue(ctx, taskPushActorKey{}, userID)
}

func TaskPushActor(ctx context.Context) string {
	userID, _ := ctx.Value(taskPushActorKey{}).(string)
	return userID
}

// TaskPushEvent is saved with the execution result so delivery can be recovered
// if the server stops before it hands the result to the push queue.
type TaskPushEvent struct {
	ID         string `json:"id"`
	UserID     string `json:"userId"`
	JobID      string `json:"jobId,omitempty"`
	SessionID  string `json:"sessionId,omitempty"`
	GraphRunID string `json:"graphRunId,omitempty"`
	MessageID  string `json:"messageId,omitempty"`
	Outcome    string `json:"outcome,omitempty"`
	FinishedAt int64  `json:"finishedAt,omitempty"`
}

func NewTaskPushEvent(userID, jobID, sessionID, graphRunID string) *TaskPushEvent {
	if userID == "" {
		return nil
	}
	return &TaskPushEvent{ID: uuid.NewString(), UserID: userID, JobID: jobID, SessionID: sessionID, GraphRunID: graphRunID}
}

func (e TaskPushEvent) ExpiresAt() time.Time {
	return time.UnixMilli(e.FinishedAt).Add(TaskPushLifetime)
}

func (e TaskPushEvent) Complete(outcome string, finishedAt int64, previous []TaskPushEvent) []TaskPushEvent {
	e.Outcome, e.FinishedAt = outcome, finishedAt
	cutoff := time.UnixMilli(finishedAt)
	results := make([]TaskPushEvent, 0, len(previous)+1)
	for _, prior := range previous {
		if prior.ExpiresAt().After(cutoff) {
			results = append(results, prior)
		}
	}
	return append(results, e)
}

type PushRegistrationRequest struct {
	DeviceToken string `json:"deviceToken"`
	DeviceModel string `json:"deviceModel,omitempty"`
	BundleID    string `json:"bundleId"`
	Environment string `json:"environment"`
	Language    string `json:"language"`
	RevokeToken string `json:"revokeToken"`
}

type PushRegistrationStatus struct {
	Available     bool   `json:"available"`
	BindingID     string `json:"bindingId,omitempty"`
	Configuration string `json:"configurationError,omitempty"`
	DeliveryError string `json:"deliveryError,omitempty"`
}

type APNSKeyMetadata struct {
	TeamID      string `json:"teamId"`
	KeyID       string `json:"keyId"`
	BundleID    string `json:"bundleId"`
	Environment string `json:"environment"`
}

type APNSKeyStatus struct {
	APNSKeyMetadata
	Enabled  bool `json:"enabled"`
	External bool `json:"external,omitempty"`
}

type APNSSendResult struct {
	KeyID      string    `json:"keyId,omitempty"`
	At         time.Time `json:"at"`
	Test       bool      `json:"test,omitempty"`
	APNSStatus int       `json:"apnsStatus,omitempty"`
	APNSID     string    `json:"apnsId,omitempty"`
	Error      string    `json:"error,omitempty"`
}

type APNSDeviceRegistration struct {
	ID          string    `json:"id"`
	DeviceModel string    `json:"deviceModel,omitempty"`
	UserID      string    `json:"userId"`
	Username    string    `json:"username,omitempty"`
	DisplayName string    `json:"displayName,omitempty"`
	BundleID    string    `json:"bundleId"`
	Environment string    `json:"environment"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

type APNSSettingsStatus struct {
	Available     bool                     `json:"available"`
	Keys          []APNSKeyStatus          `json:"keys"`
	Devices       []APNSDeviceRegistration `json:"devices"`
	Configuration string                   `json:"configurationError,omitempty"`
	LastResult    *APNSSendResult          `json:"lastResult,omitempty"`
}

type PushDevice struct {
	ID              string    `json:"id"`
	InstallationID  string    `json:"installationId"`
	UserID          string    `json:"userId"`
	SessionHash     string    `json:"sessionHash"`
	RevokeTokenHash string    `json:"revokeTokenHash"`
	DeviceToken     string    `json:"deviceToken"`
	DeviceModel     string    `json:"deviceModel,omitempty"`
	BundleID        string    `json:"bundleId"`
	Environment     string    `json:"environment"`
	Language        string    `json:"language"`
	EnabledAt       time.Time `json:"enabledAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type PushDelivery struct {
	ID            string    `json:"id"`
	Attempts      int       `json:"attempts"`
	LastAttemptAt time.Time `json:"lastAttemptAt"`
	NextAt        time.Time `json:"nextAt"`
	Finished      bool      `json:"finished"`
	APNSStatus    int       `json:"apnsStatus,omitempty"`
	APNSID        string    `json:"apnsId,omitempty"`
	Error         string    `json:"error,omitempty"`
}

type PushDispatch struct {
	Event      TaskPushEvent           `json:"event"`
	Deliveries map[string]PushDelivery `json:"deliveries"`
}

type PushState struct {
	Devices    map[string]PushDevice   `json:"devices"`
	Dispatches map[string]PushDispatch `json:"dispatches"`
	LastResult APNSSendResult          `json:"lastResult,omitzero"`
}
