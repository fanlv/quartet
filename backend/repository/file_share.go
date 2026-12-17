package repository

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/fanlv/sophia/backend/types/model"
	"github.com/fanlv/sophia/backend/types/path"
)

type FileShareRepo interface {
	Create(target model.FileShareTarget) (*model.FileShare, error)
	Get(token string) (*model.FileShare, bool)
	GetByTarget(target model.FileShareTarget) (*model.FileShare, bool)
	Delete(token string) error
}

type fileShareRepo struct {
	mu       sync.RWMutex
	shares   map[string]*model.FileShare
	filePath string
}

var (
	fileShareOnce     sync.Once
	fileShareInstance FileShareRepo
)

func GetFileShareRepo() FileShareRepo {
	fileShareOnce.Do(func() {
		fp, err := path.FileSharesFile()
		if err != nil {
			panic(fmt.Sprintf("cannot resolve file shares path: %v", err))
		}
		repo := &fileShareRepo{
			shares:   make(map[string]*model.FileShare),
			filePath: fp,
		}
		repo.load()
		fileShareInstance = repo
	})
	return fileShareInstance
}

func (r *fileShareRepo) Create(target model.FileShareTarget) (*model.FileShare, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	for _, s := range r.shares {
		if s.FileShareTarget == target {
			return s, nil
		}
	}

	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, fmt.Errorf("generate token: %w", err)
	}
	token := hex.EncodeToString(buf)

	share := &model.FileShare{
		FileShareTarget: target,
		Token:           token,
		CreatedAt:       time.Now().UnixMilli(),
	}
	r.shares[token] = share
	if err := r.save(); err != nil {
		delete(r.shares, token)
		return nil, err
	}
	return share, nil
}

func (r *fileShareRepo) Get(token string) (*model.FileShare, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	s, ok := r.shares[token]
	return s, ok
}

func (r *fileShareRepo) GetByTarget(target model.FileShareTarget) (*model.FileShare, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, s := range r.shares {
		if s.FileShareTarget == target {
			return s, true
		}
	}
	return nil, false
}

func (r *fileShareRepo) Delete(token string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	share, ok := r.shares[token]
	if !ok {
		return nil
	}
	delete(r.shares, token)
	if err := r.save(); err != nil {
		r.shares[token] = share
		return err
	}
	return nil
}

func (r *fileShareRepo) load() {
	data, err := os.ReadFile(r.filePath)
	if err != nil {
		return
	}
	var shares []*model.FileShare
	if err := json.Unmarshal(data, &shares); err != nil {
		return
	}
	for _, s := range shares {
		r.shares[s.Token] = s
	}
}

func (r *fileShareRepo) save() error {
	shares := make([]*model.FileShare, 0, len(r.shares))
	for _, s := range r.shares {
		shares = append(shares, s)
	}
	data, err := json.Marshal(shares)
	if err != nil {
		return fmt.Errorf("marshal file shares: %w", err)
	}
	return AtomicWriteFile(r.filePath, data, 0644)
}
