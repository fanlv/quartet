package taskpush

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
)

const deviceLifetime = 30 * 24 * time.Hour

var (
	ErrUnavailable = errors.New("APNs task push is unavailable")
	ErrInvalid     = errors.New("invalid push registration")
)

type Service struct {
	repo      *repository.TaskPushRepo
	apns      *apnsClient
	keyFile   string
	setupErr  error
	authorize func(sessionHash, userID string) (bool, error)
	jobExists func(jobID string) bool

	mu       sync.Mutex
	observed map[string]model.TaskPushEvent
	wake     chan struct{}
}

func NewService(authorize func(string, string) (bool, error), jobExists func(string) bool) *Service {
	repo, repoErr := repository.NewTaskPushRepo()
	apns, keyFile, configErr := loadAPNS()
	return &Service{
		repo: repo, apns: apns, keyFile: keyFile, setupErr: errors.Join(repoErr, configErr),
		authorize: authorize, jobExists: jobExists,
		observed: make(map[string]model.TaskPushEvent), wake: make(chan struct{}, 1),
	}
}

func (s *Service) Available() bool { return s != nil && s.apns != nil && s.setupErr == nil }

func (s *Service) KeyFile() string { return s.keyFile }

func (s *Service) Status(installationID string, principal *model.AuthPrincipal) model.PushRegistrationStatus {
	status := model.PushRegistrationStatus{Available: s.Available()}
	if s == nil {
		return status
	}
	if s.setupErr != nil {
		status.Configuration = s.setupErr.Error()
	}
	if !status.Available {
		return status
	}
	state := s.repo.Snapshot()
	now := time.Now()
	for _, device := range state.Devices {
		if device.InstallationID == installationID && device.UserID == principal.User.ID &&
			device.SessionHash == principal.SessionHash && s.matches(device, now) {
			status.BindingID = device.ID
			break
		}
	}
	var latest time.Time
	for _, dispatch := range state.Dispatches {
		if delivery, ok := dispatch.Deliveries[status.BindingID]; ok && delivery.LastAttemptAt.After(latest) {
			latest = delivery.LastAttemptAt
			status.DeliveryError = delivery.Error
		}
	}
	return status
}

func (s *Service) Register(installationID string, principal *model.AuthPrincipal, req model.PushRegistrationRequest) (model.PushRegistrationStatus, error) {
	if !s.Available() {
		var err error
		if s != nil {
			err = s.setupErr
		}
		return model.PushRegistrationStatus{}, errors.Join(ErrUnavailable, err)
	}
	if req.BundleID != s.apns.config.BundleID || req.Environment != s.apns.config.Environment {
		return model.PushRegistrationStatus{}, fmt.Errorf("%w: server expects bundleId %q in %s, app provided %q in %s",
			ErrInvalid, s.apns.config.BundleID, s.apns.config.Environment, req.BundleID, req.Environment)
	}
	token := strings.ToLower(req.DeviceToken)
	if _, err := hex.DecodeString(token); err != nil || len(token) == 0 || len(token) > 512 {
		return model.PushRegistrationStatus{}, fmt.Errorf("%w: device token must be a hexadecimal APNs token", ErrInvalid)
	}
	if principal.SessionHash == "" {
		return model.PushRegistrationStatus{}, fmt.Errorf("%w: missing authenticated session", ErrInvalid)
	}
	revokeHash, err := revokeTokenHash(req.RevokeToken)
	if err != nil {
		return model.PushRegistrationStatus{}, err
	}
	now := time.Now().UTC()
	var id string
	err = s.repo.Update(func(state *model.PushState) bool {
		enabledAt := now
		for key, existing := range state.Devices {
			if existing.InstallationID == installationID && existing.UserID == principal.User.ID && s.matches(existing, now) {
				id, enabledAt = key, existing.EnabledAt
				continue
			}
			if existing.InstallationID == installationID || (existing.DeviceToken == token &&
				existing.BundleID == req.BundleID && existing.Environment == req.Environment) {
				delete(state.Devices, key)
			}
		}
		if id == "" {
			id = uuid.NewString()
		}
		language := "en"
		if strings.HasPrefix(strings.ToLower(req.Language), "zh") {
			language = "zh"
		}
		state.Devices[id] = model.PushDevice{
			ID: id, InstallationID: installationID, UserID: principal.User.ID, SessionHash: principal.SessionHash,
			RevokeTokenHash: revokeHash,
			DeviceToken:     token, BundleID: req.BundleID, Environment: req.Environment, Language: language,
			EnabledAt: enabledAt, UpdatedAt: now,
		}
		return true
	})
	if err != nil {
		return model.PushRegistrationStatus{}, err
	}
	return s.Status(installationID, principal), nil
}

func (s *Service) Revoke(installationID, userID string) error {
	return s.removeBinding(func(device model.PushDevice) bool {
		return device.InstallationID == installationID && device.UserID == userID
	})
}

// RevokeWithToken lets a signed-out device retry a previously requested
// removal. This credential is scoped to removing the matching registration.
func (s *Service) RevokeWithToken(token string) error {
	hash, err := revokeTokenHash(token)
	if err != nil {
		return err
	}
	return s.removeBinding(func(device model.PushDevice) bool {
		return device.RevokeTokenHash == hash
	})
}

func revokeTokenHash(token string) (string, error) {
	if len(token) != 64 {
		return "", fmt.Errorf("%w: revoke token must be 32 bytes encoded as hex", ErrInvalid)
	}
	bytes, err := hex.DecodeString(token)
	if err != nil {
		return "", fmt.Errorf("%w: revoke token must be 32 bytes encoded as hex", ErrInvalid)
	}
	hash := sha256.Sum256(bytes)
	return hex.EncodeToString(hash[:]), nil
}

func (s *Service) removeBinding(matches func(model.PushDevice) bool) error {
	if s == nil {
		return nil
	}
	if s.repo == nil {
		return s.setupErr
	}
	return s.repo.Update(func(state *model.PushState) bool {
		changed := false
		for id, device := range state.Devices {
			if matches(device) {
				delete(state.Devices, id)
				changed = true
			}
		}
		return changed
	})
}

func (s *Service) matches(device model.PushDevice, now time.Time) bool {
	return device.BundleID == s.apns.config.BundleID && device.Environment == s.apns.config.Environment &&
		device.UpdatedAt.Add(deviceLifetime).After(now)
}

// Observe runs after the execution result is durable. The worker handles all
// writes and network requests outside the task's execution lifecycle.
func (s *Service) Observe(event model.TaskPushEvent) {
	if !s.Available() || event.UserID == "" || !event.ExpiresAt().After(time.Now()) {
		return
	}
	s.mu.Lock()
	s.observed[event.ID] = event
	s.mu.Unlock()
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *Service) Run(ctx context.Context) {
	if !s.Available() {
		if s.setupErr != nil {
			logger.Warnf(ctx, "[apns] unable to enable task push: %v", s.setupErr)
		}
		return
	}
	defer s.apns.http.CloseIdleConnections()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	var pending *deliveryResult
	for ctx.Err() == nil {
		if err := s.enqueue(time.Now().UTC()); err != nil {
			logger.Errorf(ctx, "[apns] save push queue: %v", err)
		} else {
			for ctx.Err() == nil {
				if pending == nil {
					item, ok := s.nextDelivery(time.Now().UTC())
					if !ok {
						break
					}
					result := s.deliver(ctx, item)
					pending = &result
				}
				if err := s.saveDelivery(*pending); err != nil {
					logger.Errorf(ctx, "[apns] save delivery %s: %v", pending.delivery.ID, err)
					break
				}
				pending = nil
			}
		}
		select {
		case <-ctx.Done():
		case <-s.wake:
		case <-ticker.C:
		}
	}
}

func (s *Service) enqueue(now time.Time) error {
	s.mu.Lock()
	events := s.observed
	s.observed = make(map[string]model.TaskPushEvent)
	s.mu.Unlock()
	err := s.repo.Update(func(state *model.PushState) bool {
		refs := len(state.Devices) + len(state.Dispatches)
		maps.DeleteFunc(state.Devices, func(_ string, d model.PushDevice) bool {
			return !d.UpdatedAt.Add(deviceLifetime).After(now)
		})
		maps.DeleteFunc(state.Dispatches, func(_ string, d model.PushDispatch) bool {
			return !d.Event.ExpiresAt().After(now)
		})
		changed := refs != len(state.Devices)+len(state.Dispatches)
		for id, event := range events {
			if _, exists := state.Dispatches[id]; exists || !event.ExpiresAt().After(now) {
				continue
			}
			deliveries := make(map[string]model.PushDelivery)
			for bindingID, device := range state.Devices {
				if device.UserID == event.UserID && s.matches(device, now) && device.EnabledAt.UnixMilli() <= event.FinishedAt {
					deliveries[bindingID] = model.PushDelivery{ID: uuid.NewString(), NextAt: now}
				}
			}
			state.Dispatches[id] = model.PushDispatch{Event: event, Deliveries: deliveries}
			changed = true
		}
		return changed
	})
	if err != nil {
		s.mu.Lock()
		maps.Copy(s.observed, events)
		s.mu.Unlock()
	}
	return err
}

type deliveryItem struct {
	event     model.TaskPushEvent
	bindingID string
	device    model.PushDevice
	delivery  model.PushDelivery
}

func (s *Service) nextDelivery(now time.Time) (deliveryItem, bool) {
	state := s.repo.Snapshot()
	for _, dispatch := range state.Dispatches {
		if !dispatch.Event.ExpiresAt().After(now) {
			continue
		}
		for bindingID, delivery := range dispatch.Deliveries {
			if !delivery.Finished && !delivery.NextAt.After(now) {
				return deliveryItem{dispatch.Event, bindingID, state.Devices[bindingID], delivery}, true
			}
		}
	}
	return deliveryItem{}, false
}

type deliveryResult struct {
	deliveryItem
	invalidatedAt int64
}

func (s *Service) deliver(ctx context.Context, item deliveryItem) deliveryResult {
	now := time.Now().UTC()
	result := deliveryResult{deliveryItem: item}
	delivery := &result.delivery
	delivery.Attempts++
	delivery.LastAttemptAt = now
	delivery.Finished = true
	delivery.NextAt = now
	if !s.matches(item.device, now) || item.device.UserID != item.event.UserID || !s.jobExists(item.event.JobID) {
		delivery.Error = "device binding or task is no longer available"
		return result
	}
	allowed, err := s.authorize(item.device.SessionHash, item.device.UserID)
	if err != nil {
		delivery.Error = err.Error()
		scheduleRetry(delivery, item.event.ExpiresAt(), 0)
		return result
	}
	if !allowed {
		delivery.Error = "device session no longer has task read permission"
		return result
	}
	current := s.repo.Snapshot().Devices[item.bindingID]
	if current != item.device {
		result.delivery = item.delivery
		return result
	}
	resp, err := s.apns.send(ctx, item.event, item.device, delivery.ID, now)
	delivery.APNSStatus, delivery.APNSID = resp.Status, resp.ID
	delivery.Error = ""
	switch {
	case err != nil:
		delivery.Error = err.Error()
	case resp.Status != http.StatusOK:
		delivery.Error = fmt.Sprintf("APNs HTTP %d: %s", resp.Status, resp.Reason)
	}
	if resp.Status == http.StatusGone {
		result.invalidatedAt = resp.Timestamp
	}
	switch {
	case resp.Status >= 500:
		scheduleRetry(delivery, item.event.ExpiresAt(), 15*time.Minute)
	case resp.Status == http.StatusTooManyRequests && resp.Reason != "TooManyProviderTokenUpdates", resp.Status == 0 && err != nil:
		scheduleRetry(delivery, item.event.ExpiresAt(), 0)
	}
	if delivery.Error != "" {
		logger.Warnf(ctx, "[apns] delivery=%s jobId=%s apnsId=%s error=%v", delivery.ID, item.event.JobID, delivery.APNSID, delivery.Error)
	} else {
		logger.Debugf(ctx, "[apns] accepted delivery=%s jobId=%s apnsId=%s", delivery.ID, item.event.JobID, delivery.APNSID)
	}
	return result
}

func scheduleRetry(delivery *model.PushDelivery, expiresAt time.Time, minimum time.Duration) {
	delay := 5 * time.Second << min(delivery.Attempts-1, 6)
	next := delivery.NextAt.Add(max(delay, minimum))
	if next.Before(expiresAt) {
		delivery.NextAt = next
		delivery.Finished = false
	}
}

func (s *Service) saveDelivery(result deliveryResult) error {
	return s.repo.Update(func(state *model.PushState) bool {
		dispatch, ok := state.Dispatches[result.event.ID]
		if !ok {
			return false
		}
		dispatch.Deliveries[result.bindingID] = result.delivery
		if result.delivery.APNSStatus == http.StatusGone && result.device == state.Devices[result.bindingID] &&
			(result.invalidatedAt == 0 || result.device.UpdatedAt.UnixMilli() <= result.invalidatedAt) {
			delete(state.Devices, result.bindingID)
		}
		return true
	})
}
