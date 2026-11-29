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
	"sync/atomic"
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
	repo           *repository.TaskPushRepo
	repoErr        error
	messages       *repository.PushMessageRepo
	messagesErr    error
	messagesMu     sync.RWMutex
	authorize      func(sessionHash, userID string) (bool, error)
	lookupJobTitle func(jobID string) (string, bool)

	// Job callbacks use the atomic snapshot so credential writes and in-flight
	// HTTP requests never delay job completion. The management lock protects
	// key changes and pins the current client for the duration of each send.
	managementMu sync.RWMutex
	keys         *repository.TaskPushKeyRepo
	keysErr      error
	keyring      repository.APNSKeyring
	runtime      atomic.Pointer[apnsRuntime]

	mu       sync.Mutex
	observed map[string]model.TaskPushEvent
	wake     chan struct{}
}

func NewService(authorize func(string, string) (bool, error), lookupJobTitle func(string) (string, bool)) *Service {
	repo, repoErr := repository.NewTaskPushRepo()
	messages, messagesErr := repository.NewPushMessageRepo()
	service := &Service{
		repo: repo, repoErr: repoErr,
		messages: messages, messagesErr: messagesErr,
		authorize: authorize, lookupJobTitle: lookupJobTitle,
		observed: make(map[string]model.TaskPushEvent), wake: make(chan struct{}, 1),
	}
	service.initializeKeys()
	return service
}

func (s *Service) Available() bool { return s != nil && s.available(s.runtime.Load()) }

func (s *Service) available(runtime *apnsRuntime) bool {
	return s.repo != nil && runtime != nil && runtime.client != nil
}

func (s *Service) Status(installationID string, principal *model.AuthPrincipal) model.PushRegistrationStatus {
	if s == nil {
		return model.PushRegistrationStatus{}
	}
	runtime := s.runtime.Load()
	status := model.PushRegistrationStatus{Available: s.available(runtime)}
	if err := errors.Join(s.repoErr, runtime.err); err != nil {
		status.Configuration = err.Error()
	}
	if !status.Available {
		return status
	}
	state := s.repo.Snapshot()
	now := time.Now()
	for _, device := range state.Devices {
		if device.InstallationID == installationID && device.UserID == principal.User.ID &&
			device.SessionHash == principal.SessionHash && matchesAPNSDevice(runtime.client.config, device, now) {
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
	if s == nil {
		return model.PushRegistrationStatus{}, ErrUnavailable
	}
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	runtime := s.runtime.Load()
	if !s.available(runtime) {
		return model.PushRegistrationStatus{}, errors.Join(ErrUnavailable, s.repoErr, runtime.err)
	}
	config := runtime.client.config
	if req.BundleID != config.BundleID || req.Environment != config.Environment {
		return model.PushRegistrationStatus{}, fmt.Errorf("%w: server expects bundleId %q in %s, app provided %q in %s",
			ErrInvalid, config.BundleID, config.Environment, req.BundleID, req.Environment)
	}
	token := strings.ToLower(req.DeviceToken)
	if _, err := hex.DecodeString(token); err != nil || len(token) == 0 || len(token) > 512 {
		return model.PushRegistrationStatus{}, fmt.Errorf("%w: device token must be a hexadecimal APNs token", ErrInvalid)
	}
	deviceModel := strings.TrimSpace(req.DeviceModel)
	if len(deviceModel) > 128 {
		return model.PushRegistrationStatus{}, fmt.Errorf("%w: deviceModel must be at most 128 bytes", ErrInvalid)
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
			if existing.InstallationID == installationID && existing.UserID == principal.User.ID && matchesAPNSDevice(config, existing, now) {
				id, enabledAt = key, existing.EnabledAt
				if deviceModel == "" {
					deviceModel = existing.DeviceModel
				}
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
			DeviceToken:     token, DeviceModel: deviceModel, BundleID: req.BundleID, Environment: req.Environment, Language: language,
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
		return s.repoErr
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

func sameAPNSScope(a, b model.APNSKeyMetadata) bool {
	return a.BundleID == b.BundleID && a.Environment == b.Environment
}

func matchesAPNSDevice(cfg model.APNSKeyMetadata, device model.PushDevice, now time.Time) bool {
	return device.BundleID == cfg.BundleID && device.Environment == cfg.Environment && !registrationExpired(device, now)
}

func registrationExpired(device model.PushDevice, now time.Time) bool {
	return !device.UpdatedAt.Add(deviceLifetime).After(now)
}

// Observe runs after the execution result is durable. The worker handles all
// writes and network requests outside the task's execution lifecycle.
func (s *Service) Observe(event model.TaskPushEvent) {
	runtime := s.runtime.Load()
	if !s.available(runtime) || event.UserID == "" || !runtime.accepts(event, time.Now()) {
		return
	}
	s.mu.Lock()
	s.observed[event.ID] = event
	s.mu.Unlock()
	s.notifyWorker()
}

func (s *Service) notifyWorker() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *Service) Run(ctx context.Context) {
	if err := errors.Join(s.repoErr, s.runtime.Load().err); err != nil {
		logger.Warnf(ctx, "[apns] unable to enable task push: %v", err)
	}
	if s.messages != nil {
		if err := s.messages.FinishHistoryCleanup(ctx); err != nil {
			logger.Warnf(ctx, "[apns] finish push message cleanup: %v", err)
		}
	}
	if s.repo == nil {
		return
	}
	s.recoverMessages(ctx)
	defer func() {
		if client := s.runtime.Load().client; client != nil {
			client.http.CloseIdleConnections()
		}
	}()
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
					pending = s.deliver(ctx, item)
					if pending == nil {
						break
					}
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
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	runtime := s.runtime.Load()
	if runtime.client == nil {
		return nil
	}
	s.mu.Lock()
	events := s.observed
	s.observed = make(map[string]model.TaskPushEvent)
	s.mu.Unlock()
	err := s.repo.Update(func(state *model.PushState) bool {
		refs := len(state.Devices) + len(state.Dispatches)
		maps.DeleteFunc(state.Devices, func(_ string, d model.PushDevice) bool {
			return registrationExpired(d, now)
		})
		maps.DeleteFunc(state.Dispatches, func(_ string, d model.PushDispatch) bool {
			return !d.Event.ExpiresAt().After(now)
		})
		changed := refs != len(state.Devices)+len(state.Dispatches)
		for id, event := range events {
			if _, exists := state.Dispatches[id]; exists || !runtime.accepts(event, now) {
				continue
			}
			state.Dispatches[id] = newDispatch(state.Devices, runtime.client.config, event, now)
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

func newDispatch(devices map[string]model.PushDevice, config model.APNSKeyMetadata, event model.TaskPushEvent, now time.Time) model.PushDispatch {
	deliveries := make(map[string]model.PushDelivery)
	for bindingID, device := range devices {
		if device.UserID == event.UserID && matchesAPNSDevice(config, device, now) && device.EnabledAt.UnixMilli() <= event.FinishedAt {
			deliveries[bindingID] = model.PushDelivery{ID: uuid.NewString(), NextAt: now}
		}
	}
	return model.PushDispatch{Event: event, Deliveries: deliveries}
}

type deliveryItem struct {
	event     model.TaskPushEvent
	bindingID string
	device    model.PushDevice
	delivery  model.PushDelivery
}

func (s *Service) nextDelivery(now time.Time) (deliveryItem, bool) {
	runtime := s.runtime.Load()
	if runtime.client == nil {
		return deliveryItem{}, false
	}
	state := s.repo.Snapshot()
	for _, dispatch := range state.Dispatches {
		if !runtime.accepts(dispatch.Event, now) {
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
	send          model.APNSSendResult
}

func (s *Service) deliver(ctx context.Context, item deliveryItem) *deliveryResult {
	if item.event.MessageID != "" {
		s.messagesMu.RLock()
		defer s.messagesMu.RUnlock()
	}
	now := time.Now().UTC()
	runtime := s.runtime.Load()
	if !runtime.accepts(item.event, now) {
		return nil
	}
	result := &deliveryResult{deliveryItem: item}
	delivery := &result.delivery
	delivery.Attempts++
	delivery.LastAttemptAt = now
	delivery.Finished = true
	delivery.NextAt = now
	if !matchesAPNSDevice(runtime.client.config, item.device, now) || item.device.UserID != item.event.UserID {
		delivery.Error = "device binding is no longer available"
		return result
	}
	payload, err := s.deliveryPayload(item)
	if err != nil {
		delivery.Error = err.Error()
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
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	runtime = s.runtime.Load()
	if !runtime.accepts(item.event, time.Now()) {
		return nil
	}
	if !matchesAPNSDevice(runtime.client.config, item.device, time.Now()) {
		delivery.Error = "device binding is no longer available for the active APNs configuration"
		return result
	}
	current := s.repo.Snapshot().Devices[item.bindingID]
	if current != item.device {
		result.delivery = item.delivery
		return result
	}
	resp, err := runtime.client.send(ctx, item.device, delivery.ID, item.event.ExpiresAt().Unix(), payload)
	delivery.APNSStatus, delivery.APNSID = resp.Status, resp.ID
	result.send = newSendResult(runtime.client.config.KeyID, resp, err)
	delivery.Error = result.send.Error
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
		logger.Warnf(ctx, "[apns] delivery=%s jobId=%s messageId=%s apnsId=%s error=%v", delivery.ID, item.event.JobID, item.event.MessageID, delivery.APNSID, delivery.Error)
	} else {
		logger.Debugf(ctx, "[apns] accepted delivery=%s jobId=%s messageId=%s apnsId=%s", delivery.ID, item.event.JobID, item.event.MessageID, delivery.APNSID)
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
		changed := recordSendResult(state, result.send)
		dispatch, ok := state.Dispatches[result.event.ID]
		if !ok || dispatch.Event != result.event || dispatch.Deliveries[result.bindingID].ID != result.delivery.ID {
			return changed
		}
		dispatch.Deliveries[result.bindingID] = result.delivery
		if result.delivery.APNSStatus == http.StatusGone && result.device == state.Devices[result.bindingID] &&
			(result.invalidatedAt == 0 || result.device.UpdatedAt.UnixMilli() <= result.invalidatedAt) {
			delete(state.Devices, result.bindingID)
		}
		return true
	})
}
