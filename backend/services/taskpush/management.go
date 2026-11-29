package taskpush

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
)

const MaxAPNSKeySize = 16 * 1024

var (
	ErrInvalidKey  = errors.New("invalid APNs key")
	ErrKeyNotFound = errors.New("APNs key not found")
	ErrKeyConflict = errors.New("APNs key already exists")
	ErrNoDevice    = errors.New("no eligible registered device")
)

type apnsRuntime struct {
	client *apnsClient
	since  int64
	err    error
}

func (r *apnsRuntime) accepts(event model.TaskPushEvent, now time.Time) bool {
	return r.client != nil && event.FinishedAt >= r.since && event.ExpiresAt().After(now)
}

func (s *Service) initializeKeys() {
	s.keys, s.keysErr = repository.NewTaskPushKeyRepo()
	if s.keysErr == nil {
		s.keyring, s.keysErr = s.keys.Load()
	}
	runtime := &apnsRuntime{since: s.keyring.ActiveSince, err: s.keysErr}
	if active := s.keyring.APNSCredential; active != nil {
		runtime.client, runtime.err = s.clientFor(*active)
	}
	s.runtime.Store(runtime)
}

func (s *Service) clientFor(key repository.APNSCredential) (*apnsClient, error) {
	path, err := s.keys.KeyPath(key)
	if err != nil {
		return nil, err
	}
	return newAPNSClient(key.APNSKeyMetadata, path)
}

func (s *Service) configuredKeys() []repository.APNSCredential {
	keys := s.keyring.StandbyKeys
	if active := s.keyring.APNSCredential; active != nil {
		keys = append([]repository.APNSCredential{*active}, keys...)
	}
	return keys
}

func (s *Service) findKey(keyID string) (repository.APNSCredential, error) {
	for _, key := range s.configuredKeys() {
		if key.KeyID == keyID {
			return key, nil
		}
	}
	return repository.APNSCredential{}, fmt.Errorf("%w: %s", ErrKeyNotFound, keyID)
}

func (s *Service) KeyFiles() []string {
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	var paths []string
	for _, key := range s.configuredKeys() {
		if path, err := s.keys.KeyPath(key); err == nil {
			paths = append(paths, path)
		}
	}
	return paths
}

func (s *Service) KeyFile() string {
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	if active := s.keyring.APNSCredential; active != nil {
		path, _ := s.keys.KeyPath(*active)
		return path
	}
	return ""
}

func (s *Service) APNSSettings(users []model.UserView) model.APNSSettingsStatus {
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	runtime := s.runtime.Load()
	result := model.APNSSettingsStatus{
		Available: s.available(runtime),
		Keys:      []model.APNSKeyStatus{},
		Devices:   []model.APNSDeviceRegistration{},
	}
	if err := errors.Join(s.repoErr, runtime.err); err != nil {
		result.Configuration = err.Error()
	}
	active := s.keyring.APNSCredential
	for _, key := range s.configuredKeys() {
		path, err := s.keys.KeyPath(key)
		result.Keys = append(result.Keys, model.APNSKeyStatus{
			APNSKeyMetadata: key.APNSKeyMetadata,
			Enabled:         active != nil && active.KeyID == key.KeyID,
			External:        err != nil || !s.keys.ManagedKey(path),
		})
	}
	if s.repo != nil {
		state := s.repo.Snapshot()
		result.LastResult = lastAPNSResult(state)
		result.Devices = registeredDevices(state.Devices, users, time.Now())
	}
	return result
}

func registeredDevices(devices map[string]model.PushDevice, users []model.UserView, now time.Time) []model.APNSDeviceRegistration {
	usersByID := make(map[string]model.UserView, len(users))
	for _, user := range users {
		usersByID[user.ID] = user
	}
	registrations := make([]model.APNSDeviceRegistration, 0, len(devices))
	for _, device := range devices {
		if registrationExpired(device, now) {
			continue
		}
		user := usersByID[device.UserID]
		registrations = append(registrations, model.APNSDeviceRegistration{
			ID: device.ID, DeviceModel: device.DeviceModel,
			UserID: device.UserID, Username: user.Username, DisplayName: user.DisplayName,
			BundleID: device.BundleID, Environment: device.Environment, UpdatedAt: device.UpdatedAt,
		})
	}
	slices.SortFunc(registrations, func(a, b model.APNSDeviceRegistration) int {
		if order := b.UpdatedAt.Compare(a.UpdatedAt); order != 0 {
			return order
		}
		return strings.Compare(a.ID, b.ID)
	})
	return registrations
}

func lastAPNSResult(state model.PushState) *model.APNSSendResult {
	result := state.LastResult
	if !result.At.IsZero() {
		return &result
	}
	for _, dispatch := range state.Dispatches {
		for _, delivery := range dispatch.Deliveries {
			if delivery.APNSStatus != 0 && delivery.LastAttemptAt.After(result.At) {
				result = model.APNSSendResult{At: delivery.LastAttemptAt, APNSStatus: delivery.APNSStatus,
					APNSID: delivery.APNSID, Error: delivery.Error}
			}
		}
	}
	if result.At.IsZero() {
		return nil
	}
	return &result
}

func (s *Service) UploadKey(metadata model.APNSKeyMetadata, privateKey []byte) error {
	metadata.TeamID = strings.TrimSpace(metadata.TeamID)
	metadata.KeyID = strings.TrimSpace(metadata.KeyID)
	metadata.BundleID = strings.TrimSpace(metadata.BundleID)
	if err := validateAPNSMetadata(metadata); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidKey, err)
	}
	if len(privateKey) > MaxAPNSKeySize {
		return fmt.Errorf("%w: APNs private key exceeds %d bytes", ErrInvalidKey, MaxAPNSKeySize)
	}
	if _, err := parseAPNSKey(privateKey); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidKey, err)
	}
	s.managementMu.Lock()
	defer s.managementMu.Unlock()
	if s.keysErr != nil {
		return s.keysErr
	}
	if _, err := s.findKey(metadata.KeyID); err == nil {
		return fmt.Errorf("%w: %s", ErrKeyConflict, metadata.KeyID)
	}
	key := repository.APNSCredential{APNSKeyMetadata: metadata}
	path, err := s.keys.KeyPath(key)
	if err != nil {
		return err
	}
	created, err := s.keys.StoreKey(path, privateKey)
	if errors.Is(err, os.ErrExist) {
		return fmt.Errorf("%w: %w", ErrKeyConflict, err)
	}
	if err != nil {
		return err
	}
	next := s.keyring
	next.StandbyKeys = append(slices.Clone(next.StandbyKeys), key)
	if err := s.saveKeys(next); err != nil {
		if created {
			return errors.Join(err, s.keys.DeleteKey(path))
		}
		return err
	}
	return nil
}

func (s *Service) EnableKey(keyID string) error {
	s.managementMu.Lock()
	defer s.managementMu.Unlock()
	if err := errors.Join(s.keysErr, s.repoErr); err != nil {
		return err
	}
	key, err := s.findKey(keyID)
	if err != nil {
		return err
	}
	current := s.runtime.Load()
	if current.client != nil && current.client.config.KeyID == keyID {
		return nil
	}
	client, err := s.clientFor(key)
	if err != nil {
		return err
	}
	next := s.keyring
	next.StandbyKeys = withoutAPNSKey(next.StandbyKeys, keyID)
	if active := next.APNSCredential; active != nil && active.KeyID != keyID {
		next.StandbyKeys = append(next.StandbyKeys, *active)
	}
	if current.client == nil || !sameAPNSScope(current.client.config, client.config) {
		next.ActiveSince = time.Now().UnixMilli()
	}
	next.APNSCredential = &key
	if err := s.saveKeys(next); err != nil {
		client.http.CloseIdleConnections()
		return err
	}
	s.setRuntime(&apnsRuntime{client: client, since: next.ActiveSince})
	return nil
}

func (s *Service) DisableKey(keyID string) error {
	s.managementMu.Lock()
	defer s.managementMu.Unlock()
	if s.keysErr != nil {
		return s.keysErr
	}
	if _, err := s.findKey(keyID); err != nil {
		return err
	}
	return s.disableKey(keyID)
}

func (s *Service) disableKey(keyID string) error {
	active := s.keyring.APNSCredential
	if active == nil || active.KeyID != keyID {
		return nil
	}
	next := s.keyring
	next.StandbyKeys = append(slices.Clone(next.StandbyKeys), *active)
	next.APNSCredential = nil
	next.ActiveSince = 0
	if err := s.saveKeys(next); err != nil {
		return err
	}
	s.setRuntime(&apnsRuntime{})
	return nil
}

func (s *Service) DeleteKey(keyID string) error {
	s.managementMu.Lock()
	defer s.managementMu.Unlock()
	if s.keysErr != nil {
		return s.keysErr
	}
	key, err := s.findKey(keyID)
	if err != nil {
		return err
	}
	// Persist the inactive state before touching the private file. If removal
	// or the final save fails, deleting the standby entry can be retried.
	if err := s.disableKey(keyID); err != nil {
		return err
	}
	path, pathErr := s.keys.KeyPath(key)
	if pathErr == nil && !s.sharedKeyFile(keyID, path) {
		if err := s.keys.DeleteKey(path); err != nil {
			return err
		}
	}
	next := s.keyring
	next.StandbyKeys = withoutAPNSKey(next.StandbyKeys, keyID)
	return s.saveKeys(next)
}

func (s *Service) sharedKeyFile(keyID, path string) bool {
	info, _ := os.Stat(path)
	for _, other := range s.configuredKeys() {
		if other.KeyID == keyID {
			continue
		}
		otherPath, err := s.keys.KeyPath(other)
		if err == nil {
			otherInfo, _ := os.Stat(otherPath)
			if path == otherPath || (info != nil && otherInfo != nil && os.SameFile(info, otherInfo)) {
				return true
			}
		}
	}
	return false
}

func withoutAPNSKey(keys []repository.APNSCredential, keyID string) []repository.APNSCredential {
	return slices.DeleteFunc(slices.Clone(keys), func(key repository.APNSCredential) bool { return key.KeyID == keyID })
}

func (s *Service) saveKeys(keys repository.APNSKeyring) error {
	if err := s.keys.Save(keys); err != nil {
		return err
	}
	s.keyring = keys
	return nil
}

func (s *Service) setRuntime(runtime *apnsRuntime) {
	old := s.runtime.Swap(runtime)
	if old.client != nil {
		old.client.http.CloseIdleConnections()
	}
	s.notifyWorker()
}

func (s *Service) TestKey(ctx context.Context, keyID, userID string) (model.APNSSendResult, error) {
	s.managementMu.RLock()
	defer s.managementMu.RUnlock()
	if err := errors.Join(s.keysErr, s.repoErr); err != nil {
		return model.APNSSendResult{}, err
	}
	key, err := s.findKey(keyID)
	if err != nil {
		return model.APNSSendResult{}, err
	}
	device, err := s.testDevice(userID, key.APNSKeyMetadata)
	if err != nil {
		return model.APNSSendResult{}, err
	}
	client := s.runtime.Load().client
	if client == nil || client.config.KeyID != keyID {
		client, err = s.clientFor(key)
		if err != nil {
			return model.APNSSendResult{}, err
		}
		defer client.http.CloseIdleConnections()
	}
	response, sendErr := client.sendTest(ctx, device, uuid.NewString())
	result := newSendResult(keyID, response, sendErr)
	result.Test = true
	if err := s.repo.Update(func(state *model.PushState) bool {
		return recordSendResult(state, result)
	}); err != nil {
		return result, fmt.Errorf("save APNs test result (HTTP %d, APNs ID %q, error %q): %w",
			result.APNSStatus, result.APNSID, result.Error, err)
	}
	return result, nil
}

func (s *Service) testDevice(userID string, config model.APNSKeyMetadata) (model.PushDevice, error) {
	var devices []model.PushDevice
	now := time.Now()
	for _, device := range s.repo.Snapshot().Devices {
		if device.UserID == userID && matchesAPNSDevice(config, device, now) {
			devices = append(devices, device)
		}
	}
	slices.SortFunc(devices, func(a, b model.PushDevice) int {
		if order := b.UpdatedAt.Compare(a.UpdatedAt); order != 0 {
			return order
		}
		return strings.Compare(a.ID, b.ID)
	})
	for _, device := range devices {
		allowed, err := s.authorize(device.SessionHash, userID)
		if err != nil {
			return model.PushDevice{}, err
		}
		if allowed && s.repo.Snapshot().Devices[device.ID] == device {
			return device, nil
		}
	}
	return model.PushDevice{}, fmt.Errorf("%w for your account, Bundle ID %q and environment %q", ErrNoDevice, config.BundleID, config.Environment)
}

func newSendResult(keyID string, response apnsResponse, err error) model.APNSSendResult {
	result := model.APNSSendResult{KeyID: keyID, At: time.Now().UTC(), APNSStatus: response.Status, APNSID: response.ID}
	switch {
	case err != nil:
		result.Error = err.Error()
	case response.Status != http.StatusOK:
		result.Error = fmt.Sprintf("APNs HTTP %d: %s", response.Status, response.Reason)
	}
	return result
}

func recordSendResult(state *model.PushState, result model.APNSSendResult) bool {
	if !result.At.After(state.LastResult.At) {
		return false
	}
	state.LastResult = result
	return true
}
