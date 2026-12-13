package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/fanlv/quartet/backend/pkg/fileserver"
	fsmodel "github.com/fanlv/quartet/backend/pkg/fileserver/model"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
	_ "golang.org/x/image/webp"
)

var (
	ErrNotFound = errors.New("Agent not found")
	ErrConflict = errors.New("Agent has been modified")
	ErrInvalid  = errors.New("invalid Agent configuration")
)

type Entry struct {
	Config    model.AgentConfig
	Directory model.AgentDirectory
	IsMain    bool
}

func (a Entry) Summary() model.AgentSummary {
	return model.AgentSummary{
		ID: a.Config.ID, Title: a.Config.Name, Description: a.Config.Description,
		Version: a.Config.Version + a.Directory.Version, Workdir: a.Directory.Workdir,
		DefaultAIProvider: a.Config.DefaultAIProvider, DefaultModel: a.Config.DefaultModel,
		Color: a.Config.Color, Favorite: a.Config.Favorite, SortOrder: a.Config.SortOrder,
		CreatedAt: a.Config.CreatedAt.UnixMilli(), UpdatedAt: a.Config.UpdatedAt.UnixMilli(),
		IsMain: a.IsMain, DefaultThoughtLevel: a.Config.DefaultThoughtLevel, AvatarURL: a.avatarURL(),
	}
}

func (a Entry) Identity() model.JobAgentIdentity {
	return model.JobAgentIdentity{
		ID: a.Config.ID, Name: a.Config.Name, Color: a.Config.Color,
		AvatarURL: a.avatarURL(), Deleted: a.Config.Deleted,
	}
}

func (a Entry) avatarURL() string {
	if a.Config.AvatarAsset == "" {
		return ""
	}
	return "/api/v1/agent/" + url.PathEscape(a.Config.ID) + "/avatar?asset=" + url.QueryEscape(a.Config.AvatarAsset)
}

type Service struct {
	repo     *repository.AgentRepo
	mu       sync.RWMutex
	revision atomic.Uint64
	warnings []string
}

func NewService(ctx context.Context, resolveProvider func(context.Context, string) (string, error)) (*Service, error) {
	repo, err := repository.NewAgentRepo()
	if err != nil {
		return nil, err
	}
	s := &Service{repo: repo}
	warnings, err := repository.MigrateAgentProfiles(ctx, repo, resolveProvider)
	if err != nil {
		return nil, err
	}
	s.warnings = warnings
	if err := s.initializeMain(); err != nil {
		return nil, fmt.Errorf("initialize main Agent: %w", err)
	}
	return s, nil
}

func (s *Service) initializeMain() error {
	mainID, err := s.repo.MainAgentID()
	if err != nil || mainID != "" {
		return err
	}
	ids, err := s.repo.ListIDs()
	if err != nil {
		return err
	}
	var activeIDs []string
	for _, id := range ids {
		config, err := s.repo.Load(id)
		if err != nil {
			return fmt.Errorf("read Agent %q: %w", id, err)
		}
		if !config.Deleted {
			activeIDs = append(activeIDs, id)
		}
	}
	switch len(activeIDs) {
	case 0:
	case 1:
		// This also recovers an initialization interrupted after saving the Agent.
		return s.repo.SaveMainAgentID(activeIDs[0])
	default:
		return nil
	}

	title := "Main Agent"
	request := model.AgentSettingsRequest{Title: &title}
	home, err := os.UserHomeDir()
	if err == nil {
		err = ValidateDirectory(home)
	}
	if err != nil {
		s.warnings = append(s.warnings, fmt.Sprintf("default main Agent directory: %v", err))
	} else {
		request.Workdir = &home
	}
	entry, err := s.Create(request)
	if err != nil {
		return err
	}
	return s.repo.SaveMainAgentID(entry.Config.ID)
}

type Catalog interface {
	Find(id string) (*model.AgentSummary, bool)
	Summaries() []*model.AgentSummary
	MainAgentID() (string, error)
}

func (s *Service) Find(id string) (*model.AgentSummary, bool) {
	entry, err := s.Get(id)
	if err != nil {
		if !errors.Is(err, ErrNotFound) {
			logger.Error("[Agent] read %q: %v", id, err)
		}
		return nil, false
	}
	summary := entry.Summary()
	return &summary, true
}

func (s *Service) Summaries() []*model.AgentSummary {
	entries, _ := s.List()
	summaries := make([]*model.AgentSummary, 0, len(entries))
	for _, entry := range entries {
		summary := entry.Summary()
		summaries = append(summaries, &summary)
	}
	return summaries
}

func (s *Service) Revision() uint64 { return s.revision.Load() }

func (s *Service) Read(id string) (Entry, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	mainID, err := s.repo.MainAgentID()
	if err != nil {
		return Entry{}, err
	}
	return s.read(id, mainID)
}

func (s *Service) read(id, mainID string) (Entry, error) {
	if !strings.HasPrefix(id, "agent-") {
		return Entry{}, fmt.Errorf("%w: %q", ErrNotFound, id)
	}
	config, err := s.repo.Load(id)
	if errors.Is(err, os.ErrNotExist) {
		return Entry{}, fmt.Errorf("%w: %q", ErrNotFound, id)
	}
	if err != nil {
		return Entry{}, err
	}
	directory, err := s.repo.Directory(id)
	if errors.Is(err, os.ErrNotExist) {
		directory = &model.AgentDirectory{}
	} else if err != nil {
		return Entry{}, err
	}
	return Entry{Config: *config, Directory: *directory, IsMain: id == mainID && !config.Deleted}, nil
}

func (s *Service) Get(id string) (Entry, error) {
	entry, err := s.Read(id)
	if err == nil && entry.Config.Deleted {
		err = fmt.Errorf("%w: %q has been deleted", ErrNotFound, id)
	}
	return entry, err
}

func (s *Service) List() ([]Entry, []string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.list()
}

func (s *Service) MainAgentID() (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	id, err := s.repo.MainAgentID()
	if err != nil {
		return "", err
	}
	if id == "" {
		return "", fmt.Errorf("%w: set a main Agent in Settings → Agent", ErrInvalid)
	}
	if _, err := s.activeEntry(id, id); err != nil {
		return "", fmt.Errorf("load main Agent: %w", err)
	}
	return id, nil
}

func (s *Service) SetMain(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.activeEntry(id, ""); err != nil {
		return err
	}
	return s.repo.SaveMainAgentID(id)
}

func (s *Service) activeEntry(id, mainID string) (Entry, error) {
	entry, err := s.read(id, mainID)
	if err == nil && entry.Config.Deleted {
		err = fmt.Errorf("%w: %q has been deleted", ErrNotFound, id)
	}
	return entry, err
}

func (s *Service) list() ([]Entry, []string) {
	warnings := slices.Clone(s.warnings)
	ids, err := s.repo.ListIDs()
	if err != nil {
		return nil, append(warnings, err.Error())
	}
	mainID, mainErr := s.repo.MainAgentID()
	if mainErr != nil {
		warnings = append(warnings, mainErr.Error())
	}
	entries := make([]Entry, 0, len(ids))
	foundMain := false
	for _, id := range ids {
		entry, err := s.read(id, mainID)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("read Agent %q: %v", id, err))
			continue
		}
		if !entry.Config.Deleted {
			foundMain = foundMain || entry.IsMain
			entries = append(entries, entry)
		}
	}
	if !foundMain && mainErr == nil {
		if mainID == "" {
			warnings = append(warnings, "Set a main Agent in Settings → Agent.")
		} else {
			warnings = append(warnings, fmt.Sprintf("Main Agent %q is unavailable. Check Memory sync or choose an Agent in Settings → Agent.", mainID))
		}
	}
	slices.SortFunc(entries, func(a, b Entry) int {
		switch {
		case a.Config.ID == b.Config.ID:
			return 0
		case a.IsMain:
			return -1
		case b.IsMain:
			return 1
		case a.Config.Favorite != b.Config.Favorite:
			if a.Config.Favorite {
				return -1
			}
			return 1
		case a.Config.SortOrder != b.Config.SortOrder:
			if a.Config.SortOrder < b.Config.SortOrder {
				return -1
			}
			return 1
		case !a.Config.CreatedAt.Equal(b.Config.CreatedAt):
			return a.Config.CreatedAt.Compare(b.Config.CreatedAt)
		default:
			return strings.Compare(a.Config.ID, b.Config.ID)
		}
	})
	return entries, warnings
}

func (s *Service) LocalRoots() ([]string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ids, err := s.repo.ListDirectoryIDs()
	if err != nil {
		return nil, err
	}
	var roots []string
	var errs []error
	for _, id := range ids {
		directory, err := s.repo.Directory(id)
		if err != nil {
			errs = append(errs, fmt.Errorf("read local directory for Agent %q: %w", id, err))
			continue
		}
		if filepath.IsAbs(directory.Workdir) {
			roots = append(roots, directory.Workdir)
		}
	}
	slices.Sort(roots)
	return slices.Compact(roots), errors.Join(errs...)
}

func (s *Service) Instructions(id, asset string) (string, error) {
	if asset == "" {
		return "", nil
	}
	data, err := s.repo.ReadAsset(id, "AGENTS.md", asset)
	return string(data), err
}

func (s *Service) Avatar(id, asset string) ([]byte, string, error) {
	if !strings.HasPrefix(id, "agent-") {
		return nil, "", fmt.Errorf("%w: %q", ErrNotFound, id)
	}
	data, err := s.repo.ReadAsset(id, "avatar", asset)
	if err != nil {
		return nil, "", err
	}
	contentType, err := avatarContentType(data)
	return data, contentType, err
}

func (s *Service) Create(req model.AgentSettingsRequest) (Entry, error) {
	return s.create(Entry{Config: model.AgentConfig{
		ID:        "agent-" + uuid.NewString(),
		Color:     model.RandomAgentColor(),
		CreatedAt: time.Now(),
	}}, req)
}

func (s *Service) create(next Entry, req model.AgentSettingsRequest) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := next.Config.ID
	if _, err := s.repo.Load(id); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return Entry{}, err
		}
		return Entry{}, fmt.Errorf("%w: Agent %q already exists", ErrConflict, id)
	}
	if filepath.IsAbs(next.Directory.Workdir) {
		if err := ValidateDirectory(next.Directory.Workdir); err != nil {
			return Entry{}, err
		}
	} else if next.Directory.Workdir != "" {
		return Entry{}, fmt.Errorf("%w: work directory must be absolute: %q", ErrInvalid, next.Directory.Workdir)
	}
	ids, err := s.repo.ListIDs()
	if err != nil {
		return Entry{}, err
	}
	for _, id := range ids {
		if config, err := s.repo.Load(id); err == nil {
			next.Config.SortOrder = max(next.Config.SortOrder, config.SortOrder+1)
		}
	}
	if err := s.apply(&next, req); err != nil {
		return Entry{}, err
	}
	original := Entry{Config: model.AgentConfig{ID: id}}
	return s.save(original, next, false)
}

func (s *Service) Update(id string, req model.AgentSettingsRequest) (Entry, error) {
	return s.change(id, req.ExpectedVersion, func(entry *Entry) error { return s.apply(entry, req) })
}

func (s *Service) SetFavorite(id string, favorite bool) (Entry, error) {
	return s.change(id, 0, func(entry *Entry) error {
		entry.Config.Favorite = favorite
		return nil
	})
}

func (s *Service) Reorder(ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, _ := s.list()
	if len(ids) != len(entries) {
		return fmt.Errorf("%w: expected %d active Agent IDs, received %d", ErrInvalid, len(entries), len(ids))
	}
	byID := make(map[string]model.AgentConfig, len(entries))
	for _, entry := range entries {
		byID[entry.Config.ID] = entry.Config
	}
	originals := make([]model.AgentConfig, 0, len(ids))
	updates := make([]model.AgentConfig, 0, len(ids))
	for order, id := range ids {
		config, ok := byID[id]
		if !ok {
			return fmt.Errorf("%w: Agent ID %q is unknown or repeated", ErrInvalid, id)
		}
		delete(byID, id)
		if config.SortOrder != order {
			originals = append(originals, config)
			config.SortOrder = order
			updates = append(updates, config)
		}
	}
	return s.saveConfigs(originals, updates)
}

func (s *Service) RegenerateColors() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, _ := s.list()
	originals := make([]model.AgentConfig, 0, len(entries))
	updates := make([]model.AgentConfig, 0, len(entries))
	for _, entry := range entries {
		config := entry.Config
		originals = append(originals, config)
		config.Color = model.RandomAgentColor()
		updates = append(updates, config)
	}
	return s.saveConfigs(originals, updates)
}

func (s *Service) saveConfigs(originals, updates []model.AgentConfig) error {
	now := time.Now()
	for i, config := range updates {
		config.Version++
		config.UpdatedAt = now
		if err := s.repo.Save(config); err != nil {
			errs := []error{err}
			for _, previous := range originals[:i] {
				if rollbackErr := s.repo.Save(previous); rollbackErr != nil {
					errs = append(errs, fmt.Errorf("restore Agent %q: %w", previous.ID, rollbackErr))
				}
			}
			return errors.Join(errs...)
		}
	}
	return nil
}

func (s *Service) Delete(id string) error {
	_, err := s.change(id, 0, func(entry *Entry) error {
		if entry.IsMain {
			return fmt.Errorf("%w: select another main Agent before deleting %q", ErrInvalid, id)
		}
		entry.Config.Deleted = true
		return nil
	})
	return err
}

func (s *Service) change(id string, expectedVersion uint64, edit func(*Entry) error) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	mainID, err := s.repo.MainAgentID()
	if err != nil {
		return Entry{}, err
	}
	current, err := s.activeEntry(id, mainID)
	if err != nil {
		return Entry{}, err
	}
	if expectedVersion != 0 && expectedVersion != current.Summary().Version {
		return Entry{}, fmt.Errorf("%w: Agent %q, reload its current settings", ErrConflict, id)
	}
	next := current
	if err := edit(&next); err != nil {
		return Entry{}, err
	}
	return s.save(current, next, true)
}

func (s *Service) save(current, next Entry, existing bool) (Entry, error) {
	id := next.Config.ID
	dirChanged := current.Directory.Workdir != next.Directory.Workdir
	if dirChanged {
		next.Directory.Version++
		if err := s.repo.SaveDirectory(id, next.Directory); err != nil {
			return Entry{}, err
		}
	}
	if next.Config != current.Config {
		next.Config.Version++
		next.Config.UpdatedAt = time.Now()
		if err := s.repo.Save(next.Config); err != nil {
			if dirChanged {
				rollback := s.repo.RemoveDirectory
				if existing {
					rollback = func(id string) error { return s.repo.SaveDirectory(id, current.Directory) }
				}
				if undoErr := rollback(id); undoErr != nil {
					s.revision.Add(1)
					return Entry{}, errors.Join(err, fmt.Errorf("restore local Agent directory: %w", undoErr))
				}
			}
			return Entry{}, err
		}
	}
	if dirChanged {
		s.revision.Add(1)
	}
	return next, nil
}

func (s *Service) apply(entry *Entry, req model.AgentSettingsRequest) error {
	config := &entry.Config
	setString(&config.Name, req.Title)
	if config.Name == "" {
		return fmt.Errorf("%w: name is required", ErrInvalid)
	}
	setString(&config.Description, req.Description)
	previousProvider := config.DefaultAIProvider
	previousModel := config.DefaultModel
	setString(&config.DefaultAIProvider, req.DefaultAIProvider)
	if config.DefaultAIProvider != previousProvider {
		config.DefaultModel = ""
		config.DefaultThoughtLevel = ""
	}
	setString(&config.DefaultModel, req.DefaultModel)
	if config.DefaultModel != previousModel {
		config.DefaultThoughtLevel = ""
	}
	setString(&config.DefaultThoughtLevel, req.DefaultThoughtLevel)
	if config.DefaultAIProvider == "" && (config.DefaultModel != "" || config.DefaultThoughtLevel != "") {
		return fmt.Errorf("%w: model and thought level require an AI Provider", ErrInvalid)
	}
	if req.Workdir != nil {
		dir := strings.TrimSpace(*req.Workdir)
		if dir != entry.Directory.Workdir && dir != "" {
			if err := ValidateDirectory(dir); err != nil {
				return err
			}
		}
		entry.Directory.Workdir = dir
	}
	if req.Instructions != nil {
		config.InstructionsAsset = ""
		if *req.Instructions != "" {
			if !utf8.ValidString(*req.Instructions) {
				return fmt.Errorf("%w: AGENTS.md must be UTF-8", ErrInvalid)
			}
			asset, err := s.repo.SaveAsset(config.ID, "AGENTS.md", []byte(*req.Instructions))
			if err != nil {
				return err
			}
			config.InstructionsAsset = asset
		}
	}
	if req.AvatarBase64 != nil {
		config.AvatarAsset = ""
		if *req.AvatarBase64 != "" {
			data, err := base64.StdEncoding.DecodeString(*req.AvatarBase64)
			if err != nil {
				return fmt.Errorf("%w: decode avatar: %v", ErrInvalid, err)
			}
			if _, err := avatarContentType(data); err != nil {
				return err
			}
			if _, _, err := image.DecodeConfig(bytes.NewReader(data)); err != nil {
				return fmt.Errorf("%w: decode avatar image: %v", ErrInvalid, err)
			}
			asset, err := s.repo.SaveAsset(config.ID, "avatar", data)
			if err != nil {
				return err
			}
			config.AvatarAsset = asset
		}
	}
	return nil
}

func setString(dst, value *string) {
	if value != nil {
		*dst = strings.TrimSpace(*value)
	}
}

func ValidateDirectory(dir string) error {
	if !filepath.IsAbs(dir) {
		return fmt.Errorf("%w: work directory must be absolute: %q", ErrInvalid, dir)
	}
	stat, err := fileserver.GetFileManager().FileStat(&fsmodel.FileStatRequest{Path: dir})
	if err != nil {
		return fmt.Errorf("%w: check work directory %q: %v", ErrInvalid, dir, err)
	}
	if !stat.Exists || !stat.IsDir {
		return fmt.Errorf("%w: work directory does not exist or is not a directory: %q", ErrInvalid, dir)
	}
	return nil
}

func avatarContentType(data []byte) (string, error) {
	contentType := http.DetectContentType(data)
	switch contentType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return contentType, nil
	default:
		return "", fmt.Errorf("%w: unsupported avatar image type %s", ErrInvalid, contentType)
	}
}
