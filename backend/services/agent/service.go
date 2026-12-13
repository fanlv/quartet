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
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/consts"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
	_ "golang.org/x/image/webp"
)

// Reuse the scope IDs already used by Job, Session, GraphRun and client drafts.
const MainID = consts.DefaultWorkspaceID

var (
	ErrNotFound = errors.New("Agent not found")
	ErrConflict = errors.New("Agent has been modified")
	ErrInvalid  = errors.New("invalid Agent configuration")
)

type Entry struct {
	Config    model.AgentConfig
	Directory model.AgentDirectory
}

func (a Entry) Workspace() *model.Workspace {
	return &model.Workspace{
		ID: a.Config.ID, Title: a.Config.Name, Description: a.Config.Description,
		Version: a.Config.Version + a.Directory.Version, Workdir: a.Directory.Workdir,
		DefaultAIProvider: a.Config.DefaultAIProvider, DefaultModel: a.Config.DefaultModel,
		Color: a.Config.Color, Favorite: a.Config.Favorite, SortOrder: a.Config.SortOrder,
		CreatedAt: a.Config.CreatedAt, UpdatedAt: a.Config.UpdatedAt, Deleted: a.Config.Deleted,
		Agent: true, DefaultThoughtLevel: a.Config.DefaultThoughtLevel, AvatarURL: a.avatarURL(),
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
	repo         *repository.AgentRepo
	mu           sync.RWMutex
	revision     atomic.Uint64
	warnings     []string
	legacyScopes []string
}

func NewService(ctx context.Context, defaultWorkdir string, resolveProvider func(context.Context, string) (string, error)) (*Service, error) {
	repo, err := repository.NewAgentRepo()
	if err != nil {
		return nil, err
	}
	legacy, err := repository.NewWorkspaceRepo()
	if err != nil {
		return nil, err
	}
	s := &Service{repo: repo}
	ids, err := legacy.ListIDs()
	if err != nil {
		return nil, fmt.Errorf("enumerate Workspaces for Agent migration: %w", err)
	}
	for _, id := range ids {
		ws, err := legacy.Load(id)
		if err == nil && ws.ID != id {
			err = fmt.Errorf("stored Workspace ID %q does not match directory %q", ws.ID, id)
		}
		if err == nil && !ws.Deleted {
			s.legacyScopes = append(s.legacyScopes, id)
			err = s.migrate(ctx, ws, resolveProvider)
		}
		if err != nil {
			s.warnings = append(s.warnings, fmt.Sprintf("migrate Workspace %q: %v", id, err))
			if id == MainID {
				// Keep an existing migrated main Agent available when an
				// obsolete source record cannot be read.
				if _, loadErr := s.repo.Load(MainID); loadErr != nil {
					return nil, errors.New(s.warnings[len(s.warnings)-1])
				}
			}
		}
	}
	main, err := s.repo.Load(MainID)
	if errors.Is(err, os.ErrNotExist) {
		ws := model.NewWorkspace("Main Agent", "", defaultWorkdir)
		ws.ID = MainID
		err = s.migrate(ctx, ws, nil)
	}
	if err != nil {
		return nil, fmt.Errorf("initialize main Agent: %w", err)
	}
	if main != nil && main.Deleted {
		main.Deleted = false
		main.Version++
		if err := s.repo.Save(*main); err != nil {
			return nil, fmt.Errorf("restore main Agent: %w", err)
		}
	}
	return s, nil
}

func (s *Service) migrate(ctx context.Context, ws *model.Workspace, resolveProvider func(context.Context, string) (string, error)) error {
	config, err := s.repo.Load(ws.ID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if config != nil && config.Deleted {
		return nil
	}
	if config == nil {
		name := ws.Title
		if strings.TrimSpace(name) == "" {
			name = ws.ID
		}
		config = &model.AgentConfig{
			ID: ws.ID, Name: name, Description: ws.Description,
			DefaultAIProvider: ws.DefaultAIProvider, DefaultModel: ws.DefaultModel,
			Color: ws.Color, Favorite: ws.Favorite, SortOrder: ws.SortOrder,
			Version: max(ws.Version, 1), CreatedAt: ws.CreatedAt, UpdatedAt: ws.UpdatedAt,
		}
		if config.DefaultAIProvider != "" && resolveProvider != nil {
			provider, err := resolveProvider(ctx, config.DefaultAIProvider)
			if err != nil {
				s.warnings = append(s.warnings, fmt.Sprintf("Agent %q default AI Provider: %v", ws.ID, err))
			} else {
				config.DefaultAIProvider = provider
			}
		}
		if err := s.repo.Save(*config); err != nil {
			return err
		}
	}
	// A present empty binding is a deliberate local choice. Preserve it
	// and any other previously saved binding when the migration reruns.
	if _, err := s.repo.Directory(ws.ID); errors.Is(err, os.ErrNotExist) {
		return s.repo.SaveDirectory(ws.ID, model.AgentDirectory{Workdir: ws.Workdir})
	} else {
		return err
	}
}

func (s *Service) Revision() uint64 { return s.revision.Load() }

func (s *Service) Read(id string) (Entry, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.read(id)
}

func (s *Service) read(id string) (Entry, error) {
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
	return Entry{Config: *config, Directory: *directory}, nil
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

func (s *Service) list() ([]Entry, []string) {
	warnings := slices.Clone(s.warnings)
	ids, err := s.repo.ListIDs()
	if err != nil {
		return nil, append(warnings, err.Error())
	}
	entries := make([]Entry, 0, len(ids))
	for _, id := range ids {
		entry, err := s.read(id)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("read Agent %q: %v", id, err))
			continue
		}
		if !entry.Config.Deleted {
			entries = append(entries, entry)
		}
	}
	slices.SortFunc(entries, func(a, b Entry) int {
		switch {
		case a.Config.ID == b.Config.ID:
			return 0
		case a.Config.ID == MainID:
			return -1
		case b.Config.ID == MainID:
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

func (s *Service) DirectoryIDs() ([]string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ids, err := s.repo.ListDirectoryIDs()
	ids = append(ids, s.legacyScopes...)
	slices.Sort(ids)
	return slices.Compact(ids), err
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
	data, err := s.repo.ReadAsset(id, "avatar", asset)
	if err != nil {
		return nil, "", err
	}
	contentType, err := avatarContentType(data)
	return data, contentType, err
}

func (s *Service) Create(req model.AgentSettingsRequest) (Entry, error) {
	ws := model.NewWorkspace("", "", "")
	ws.ID = "agent-" + uuid.NewString()
	return s.CreateFromWorkspace(ws, req)
}

func (s *Service) CreateFromWorkspace(ws *model.Workspace, req model.AgentSettingsRequest) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.repo.Load(ws.ID); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return Entry{}, err
		}
		return Entry{}, fmt.Errorf("%w: Agent %q already exists", ErrConflict, ws.ID)
	}
	original := Entry{Config: model.AgentConfig{ID: ws.ID}}
	next := Entry{
		Config: model.AgentConfig{
			ID: ws.ID, Name: ws.Title, Description: ws.Description,
			DefaultAIProvider: ws.DefaultAIProvider, DefaultModel: ws.DefaultModel,
			Color: ws.Color, CreatedAt: ws.CreatedAt, UpdatedAt: time.Now(),
		},
		Directory: model.AgentDirectory{Workdir: ws.Workdir},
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
		config.Color = model.RandomWorkspaceColor()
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
	if id == MainID {
		return fmt.Errorf("%w: the main Agent cannot be deleted", ErrInvalid)
	}
	_, err := s.change(id, 0, func(entry *Entry) error {
		entry.Config.Deleted = true
		return nil
	})
	return err
}

func (s *Service) change(id string, expectedVersion uint64, edit func(*Entry) error) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, err := s.read(id)
	if err != nil {
		return Entry{}, err
	}
	if current.Config.Deleted {
		return Entry{}, fmt.Errorf("%w: %q has been deleted", ErrNotFound, id)
	}
	if expectedVersion != 0 && expectedVersion != current.Workspace().Version {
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
