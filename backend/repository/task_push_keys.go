package repository

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/fanlv/quartet/backend/types/model"
	typepath "github.com/fanlv/quartet/backend/types/path"
)

type APNSCredential struct {
	model.APNSKeyMetadata
	KeyFile string `json:"keyFile,omitempty"`
}

type APNSKeyring struct {
	// The active credential uses the original top-level apns.json fields.
	*APNSCredential
	StandbyKeys []APNSCredential `json:"standbyKeys,omitempty"`
	ActiveSince int64            `json:"activeSince,omitempty"`
}

type TaskPushKeyRepo struct {
	configFile string
	keyDir     string
}

func NewTaskPushKeyRepo() (*TaskPushKeyRepo, error) {
	configFile, err := typepath.TaskPushConfigFile()
	if err != nil {
		return nil, err
	}
	secretsDir, err := typepath.QuartetSecretsDir()
	if err != nil {
		return nil, err
	}
	return &TaskPushKeyRepo{configFile: configFile, keyDir: filepath.Join(secretsDir, "apns")}, nil
}

func (r *TaskPushKeyRepo) Load() (APNSKeyring, error) {
	keys, err := readJSONFile[APNSKeyring](r.configFile)
	if errors.Is(err, os.ErrNotExist) {
		return APNSKeyring{}, nil
	}
	if err != nil {
		return APNSKeyring{}, err
	}
	return *keys, nil
}

func (r *TaskPushKeyRepo) Save(keys APNSKeyring) error {
	if keys.APNSCredential == nil && len(keys.StandbyKeys) == 0 {
		err := os.Remove(r.configFile)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return writeJSONFile(r.configFile, keys, 0o600)
}

func (r *TaskPushKeyRepo) KeyPath(key APNSCredential) (string, error) {
	name := key.KeyFile
	if name == "" {
		name = "AuthKey_" + key.KeyID + ".p8"
	}
	if filepath.IsAbs(name) {
		return filepath.Clean(name), nil
	}
	if filepath.Base(name) != name || name == "." || name == ".." {
		return "", fmt.Errorf("APNs keyFile must be a filename or an absolute path")
	}
	return filepath.Join(r.keyDir, name), nil
}

func (r *TaskPushKeyRepo) ManagedKey(path string) bool {
	if filepath.Dir(path) != r.keyDir {
		return false
	}
	info, err := os.Lstat(path)
	return err != nil || info.Mode().IsRegular()
}

// StoreKey allows retrying an upload interrupted after the private file was written.
// A different existing file must be handled by the operator who owns that file.
func (r *TaskPushKeyRepo) StoreKey(path string, data []byte) (created bool, err error) {
	if !r.ManagedKey(path) {
		return false, fmt.Errorf("APNs key %s must be a regular file in the managed key directory", path)
	}
	if err := os.MkdirAll(r.keyDir, 0o700); err != nil {
		return false, err
	}
	if err := os.Chmod(r.keyDir, 0o700); err != nil {
		return false, err
	}
	existing, err := os.ReadFile(path)
	switch {
	case err == nil:
		if !bytes.Equal(existing, data) {
			return false, fmt.Errorf("APNs key file %s already exists with different contents: %w", path, os.ErrExist)
		}
		return false, os.Chmod(path, 0o600)
	case !errors.Is(err, os.ErrNotExist):
		return false, err
	}
	if err := AtomicWriteFile(path, data, 0o600); err != nil {
		return false, err
	}
	return true, nil
}

func (r *TaskPushKeyRepo) DeleteKey(path string) error {
	if !r.ManagedKey(path) {
		return nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
