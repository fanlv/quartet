package messagepreset

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/fanlv/sophia/backend/repository"
	"github.com/fanlv/sophia/backend/types/model"
	"github.com/google/uuid"
)

const (
	maxContentBytes = 32 * 1024
	maxNameRunes    = 80
)

var (
	ErrConflict   = repository.ErrMessagePresetConflict
	ErrValidation = errors.New("invalid message preset configuration")
)

type Service struct {
	repo repository.MessagePresetRepo
}

func NewService() (*Service, error) {
	repo, err := repository.NewMessagePresetRepo()
	if err != nil {
		return nil, err
	}
	return &Service{repo: repo}, nil
}

func validateAndNormalize(messages []model.MessagePreset, generateIDs bool) error {
	seen := make(map[string]struct{}, len(messages))
	for i := range messages {
		item := &messages[i]
		if !utf8.ValidString(item.Name) || !utf8.ValidString(item.Content) {
			return fmt.Errorf("%w: message at index %d contains invalid UTF-8", ErrValidation, i)
		}
		if strings.TrimSpace(item.Content) == "" {
			return fmt.Errorf("%w: message at index %d content is empty", ErrValidation, i)
		}
		if len(item.Content) > maxContentBytes {
			return fmt.Errorf("%w: message at index %d content size %d bytes exceeds limit %d bytes", ErrValidation, i, len(item.Content), maxContentBytes)
		}
		if nameLength := utf8.RuneCountInString(item.Name); nameLength > maxNameRunes {
			return fmt.Errorf("%w: message at index %d name length %d characters exceeds limit %d", ErrValidation, i, nameLength, maxNameRunes)
		}
		item.Name = strings.TrimSpace(item.Name)
		item.AIProviderID = strings.TrimSpace(item.AIProviderID)
		item.ModelID = strings.TrimSpace(item.ModelID)
		item.ThoughtLevel = strings.TrimSpace(item.ThoughtLevel)
		if strings.TrimSpace(item.ID) == "" {
			if !generateIDs {
				return fmt.Errorf("%w: message at index %d id is empty", ErrValidation, i)
			}
			item.ID = "preset-" + uuid.NewString()
		}
		if strings.ContainsAny(item.ID, "/\\") || strings.Contains(item.ID, "..") {
			return fmt.Errorf("%w: message at index %d has invalid id %q", ErrValidation, i, item.ID)
		}
		if _, exists := seen[item.ID]; exists {
			return fmt.Errorf("%w: message id %q is duplicated", ErrValidation, item.ID)
		}
		seen[item.ID] = struct{}{}
	}
	return nil
}

func (s *Service) Get() (*model.MessagePresetsResponse, error) {
	stored, err := s.repo.Get()
	if err != nil {
		return nil, err
	}
	if err := validateAndNormalize(stored.Config.Messages, false); err != nil {
		return nil, fmt.Errorf("validate message preset configuration %s: %w", stored.File, err)
	}
	return &model.MessagePresetsResponse{Revision: stored.Revision, Config: stored.Config}, nil
}

func (s *Service) Save(req model.SaveMessagePresetsRequest) (*model.MessagePresetsResponse, error) {
	if req.Messages == nil {
		return nil, fmt.Errorf("%w: messages must be an array", ErrValidation)
	}
	messages := slices.Clone(req.Messages)
	if err := validateAndNormalize(messages, true); err != nil {
		return nil, err
	}
	config := model.MessagePresetConfig{SchemaVersion: model.MessagePresetSchemaVersion, Messages: messages}
	stored, err := s.repo.Save(req.Revision, config)
	if err != nil {
		return nil, err
	}
	return &model.MessagePresetsResponse{Revision: stored.Revision, Config: stored.Config}, nil
}
