package fileshare

import (
	"github.com/fanlv/sophia/backend/repository"
	"github.com/fanlv/sophia/backend/types/model"
)

// Service exposes file-share persistence without leaking repository types into
// the HTTP layer. Path authorization remains with the caller because the same
// policy is shared by all file endpoints.
type Service interface {
	Create(target model.FileShareTarget) (*model.FileShare, error)
	Get(token string) (*model.FileShare, bool)
	GetByTarget(target model.FileShareTarget) (*model.FileShare, bool)
	Delete(token string) error
}

type serviceImpl struct {
	repo repository.FileShareRepo
}

func NewService() Service {
	return &serviceImpl{repo: repository.GetFileShareRepo()}
}

func (s *serviceImpl) Create(target model.FileShareTarget) (*model.FileShare, error) {
	return s.repo.Create(target)
}

func (s *serviceImpl) Get(token string) (*model.FileShare, bool) {
	return s.repo.Get(token)
}

func (s *serviceImpl) GetByTarget(target model.FileShareTarget) (*model.FileShare, bool) {
	return s.repo.GetByTarget(target)
}

func (s *serviceImpl) Delete(token string) error {
	return s.repo.Delete(token)
}
