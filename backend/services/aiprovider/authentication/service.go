// Package authentication coordinates explicit ACP login without owning the
// AI Providers' credential files. Discovery and background probes never authenticate.
package authentication

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	pkgacp "github.com/fanlv/quartet/backend/pkg/acp"
	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/pkg/fileserver"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/config"
	"github.com/fanlv/quartet/backend/types/consts"
	"github.com/fanlv/quartet/backend/types/model"
)

const loginTimeout = 10 * time.Minute

var ErrInProgress = errors.New("AI Provider authentication is already in progress")

type attempt struct {
	view       model.AIProviderAuthAttempt
	methods    []model.AIProviderAuthMethod
	cancel     context.CancelFunc
	linkBuffer string
	envVersion int64
	done       chan struct{}
}

type Service struct {
	root     context.Context
	catalog  *catalog.Service
	settings config.SettingsService
	cache    *probe.CacheService
	acquire  func(string) (func(), bool)
	mu       sync.Mutex
	attempts map[string]*attempt
}

func NewService(root context.Context, catalog *catalog.Service, settings config.SettingsService, cache *probe.CacheService, acquire func(string) (func(), bool)) *Service {
	return &Service{root: root, catalog: catalog, settings: settings, cache: cache, acquire: acquire, attempts: make(map[string]*attempt)}
}

func (s *Service) binding(ctx context.Context, aiProviderID, revision string) (model.AIProviderRuntimeBinding, error) {
	resolved, found, err := s.catalog.ResolveBinding(ctx, aiProviderID, "")
	if err != nil {
		return resolved, err
	}
	if !found {
		return resolved, fmt.Errorf("AIProviderID %q does not exist", aiProviderID)
	}
	entry, _, err := s.catalog.Find(ctx, aiProviderID)
	if err != nil {
		return resolved, err
	}
	if (entry.Builtin != nil && entry.Builtin.Deprecated) ||
		(entry.Custom != nil && entry.Custom.Lifecycle != model.AIProviderLifecycleActive) {
		return resolved, fmt.Errorf("AIProviderID %q is not active", aiProviderID)
	}
	if revision != "" && revision != resolved.Revision {
		return resolved, fmt.Errorf("AIProviderID %q revision changed: requested=%q current=%q; refresh before authenticating", aiProviderID, revision, resolved.Revision)
	}
	installed := (aiproviderinstall.Checker{}).Check(aiproviderinstall.Definition{Bin: resolved.Definition.Bin, ACPProgram: resolved.Definition.ACPProgram})
	if !installed.Installed {
		return resolved, fmt.Errorf("AIProviderID %q is not installed: %s", aiProviderID, installed.Error)
	}
	return resolved, nil
}

func (s *Service) connect(ctx context.Context, binding model.AIProviderRuntimeBinding, output func(string), link func(string, string)) (*pkgacp.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := pkgacp.RegisterAIProviderRuntime(binding.RuntimeKey, pkgacp.RuntimeDefinition{
		Program: binding.Definition.ACPProgram, Args: binding.Definition.ACPArgs, EnvKey: binding.AIProviderID,
	}); err != nil {
		return nil, err
	}
	workdir, err := fileserver.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return pkgacp.NewAuthenticationConn(ctx, binding.RuntimeKey, workdir, output, link)
}

func (s *Service) Info(ctx context.Context, aiProviderID string) (model.AIProviderAuthResponse, error) {
	binding, err := s.binding(ctx, aiProviderID, "")
	if err != nil {
		return model.AIProviderAuthResponse{}, err
	}
	envVersion := s.settings.GetACPEnvVersion(aiProviderID)
	s.mu.Lock()
	s.pruneLocked()
	previous := s.attempts[aiProviderID]
	var previousView *model.AIProviderAuthAttempt
	if previous != nil && previous.view.Revision == binding.Revision && (previous.cancel != nil || previous.envVersion == envVersion) {
		copy := s.snapshotLocked(previous)
		previousView = &copy
		if previous.cancel != nil {
			methods := append([]model.AIProviderAuthMethod{}, previous.methods...)
			response := model.AIProviderAuthResponse{AIProviderID: aiProviderID, Revision: binding.Revision, Methods: methods, Attempt: previousView}
			s.mu.Unlock()
			return response, nil
		}
	}
	s.mu.Unlock()
	release, acquired := s.acquire(aiProviderID)
	if !acquired {
		return model.AIProviderAuthResponse{}, fmt.Errorf("AIProviderID %q is being deleted", aiProviderID)
	}
	defer release()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	conn, err := s.connect(ctx, binding, nil, nil)
	if err != nil {
		return model.AIProviderAuthResponse{}, err
	}
	defer conn.Close()
	return model.AIProviderAuthResponse{AIProviderID: aiProviderID, Revision: binding.Revision, Methods: s.methods(binding, conn.AuthMethods()), Attempt: previousView}, nil
}

func (s *Service) methods(binding model.AIProviderRuntimeBinding, advertised []pkgacp.AuthMethod) []model.AIProviderAuthMethod {
	methods := make([]model.AIProviderAuthMethod, 0, len(advertised))
	for _, method := range advertised {
		view := model.AIProviderAuthMethod{ID: method.ID, Name: method.Name, Description: method.Description, Type: method.Type}
		switch method.Type {
		case "", "agent":
			view.Type = "aiProvider"
			// Older adapters express API-key methods as AI Provider authentication.
			if view.ID == "gemini-api-key" {
				view.Environment = []string{consts.EnvKeyGeminiAPIKey}
			}
			if view.ID == "api-key" && binding.AIProviderID == "codex" {
				view.Environment = []string{consts.EnvKeyOpenAIAPIKey}
			}
		case "terminal":
			program := binding.Definition.ACPProgram
			if path, err := executil.LookPath(program); err == nil {
				program = path
			}
			args := append(append([]string(nil), binding.Definition.ACPArgs...), method.Args...)
			view.Command = executil.ShellCommand(program, args, method.Env)
			for key := range s.settings.GetACPEnvVars(binding.AIProviderID) {
				view.Environment = append(view.Environment, key)
			}
			sort.Strings(view.Environment)
		case "env_var":
			for _, variable := range method.Vars {
				view.Environment = append(view.Environment, variable.Name)
			}
		default:
			continue
		}
		methods = append(methods, view)
	}
	return methods
}

// Start is idempotent for an already working login: verify first, authenticate
// only when session/new reports missing credentials, then verify again using a
// fresh process and the exact current environment version.
func (s *Service) Start(ctx context.Context, aiProviderID string, request model.AIProviderAuthRequest) (model.AIProviderAuthAttempt, error) {
	if request.Revision == "" || request.MethodID == "" {
		return model.AIProviderAuthAttempt{}, fmt.Errorf("revision and method_id are required")
	}
	binding, err := s.binding(ctx, aiProviderID, request.Revision)
	if err != nil {
		return model.AIProviderAuthAttempt{}, err
	}
	release, acquired := s.acquire(aiProviderID)
	if !acquired {
		return model.AIProviderAuthAttempt{}, fmt.Errorf("AIProviderID %q is being deleted", aiProviderID)
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		release()
		return model.AIProviderAuthAttempt{}, err
	}
	loginCtx, cancel := context.WithTimeout(s.root, loginTimeout)
	envVersion := s.settings.GetACPEnvVersion(aiProviderID)
	record := &attempt{view: model.AIProviderAuthAttempt{
		ID: hex.EncodeToString(id[:]), AIProviderID: aiProviderID, Revision: binding.Revision,
		MethodID: request.MethodID, Status: "checking", StartedAt: time.Now().UnixMilli(),
	}, cancel: cancel, envVersion: envVersion, done: make(chan struct{})}
	s.mu.Lock()
	s.pruneLocked()
	if previous := s.attempts[aiProviderID]; previous != nil && previous.cancel != nil {
		s.mu.Unlock()
		cancel()
		release()
		return model.AIProviderAuthAttempt{}, fmt.Errorf("%w: %q", ErrInProgress, aiProviderID)
	}
	s.attempts[aiProviderID] = record
	initial := s.snapshotLocked(record)
	s.mu.Unlock()
	go func() {
		defer close(record.done)
		defer release()
		defer cancel()
		err := s.run(loginCtx, binding, envVersion, record)
		s.mu.Lock()
		defer s.mu.Unlock()
		record.cancel = nil
		record.view.FinishedAt = time.Now().UnixMilli()
		if err != nil {
			record.view.Status, record.view.Error = "error", err.Error()
			if errors.Is(err, context.Canceled) {
				record.view.Status = "cancelled"
			}
		} else {
			record.view.Status = "available"
		}
	}()
	return initial, nil
}

func (s *Service) run(ctx context.Context, binding model.AIProviderRuntimeBinding, envVersion int64, record *attempt) error {
	validation, err := probe.ValidateBinding(ctx, binding, envVersion, nil)
	if persistErr := s.cache.PersistNow(ctx); persistErr != nil {
		return errors.Join(err, fmt.Errorf("persist ACP validation failed: %w", persistErr))
	}
	if err != nil && !validation.AuthenticationRequired {
		return err
	}
	if validation.Success {
		return s.ensureCurrent(ctx, binding, envVersion)
	}
	if err := s.ensureCurrent(ctx, binding, envVersion); err != nil {
		return err
	}
	conn, err := s.connect(ctx, binding, func(chunk string) {
		s.mu.Lock()
		record.view.Output += chunk
		record.linkBuffer += chunk
		lastNewline := strings.LastIndexByte(record.linkBuffer, '\n')
		var completeLines string
		if lastNewline >= 0 {
			completeLines = record.linkBuffer[:lastNewline+1]
			record.linkBuffer = record.linkBuffer[lastNewline+1:]
		}
		s.mu.Unlock()
		for _, raw := range authURLPattern.FindAllString(completeLines, -1) {
			s.addLink(record, raw, "")
		}
	}, func(url, message string) { s.addLink(record, url, message) })
	if err != nil {
		return err
	}
	methods := s.methods(binding, conn.AuthMethods())
	s.mu.Lock()
	record.methods = methods
	record.view.Status = "authenticating"
	s.mu.Unlock()
	// Close before verification: an OAuth flow abandoned by session/new must
	// never survive and compete with this explicit login's callback listener.
	err = conn.Authenticate(ctx, record.view.MethodID)
	conn.Close()
	s.mu.Lock()
	remainder := record.linkBuffer
	record.linkBuffer = ""
	s.mu.Unlock()
	for _, raw := range authURLPattern.FindAllString(remainder, -1) {
		s.addLink(record, raw, "")
	}
	if err != nil {
		return err
	}
	if err := s.ensureCurrent(ctx, binding, envVersion); err != nil {
		return err
	}
	s.mu.Lock()
	record.view.Status = "validating"
	s.mu.Unlock()
	_, err = probe.ValidateBinding(ctx, binding, envVersion, nil)
	if persistErr := s.cache.PersistNow(ctx); persistErr != nil {
		if err != nil {
			return fmt.Errorf("%w; persist ACP validation failed: %v", err, persistErr)
		}
		return fmt.Errorf("persist ACP validation failed: %w", persistErr)
	}
	if err != nil {
		return fmt.Errorf("authentication completed, but ACP validation failed: %w", err)
	}
	return s.ensureCurrent(ctx, binding, envVersion)
}

func (s *Service) ensureCurrent(ctx context.Context, binding model.AIProviderRuntimeBinding, envVersion int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := s.binding(ctx, binding.AIProviderID, binding.Revision); err != nil {
		return err
	}
	if current := s.settings.GetACPEnvVersion(binding.AIProviderID); current != envVersion {
		return fmt.Errorf("AIProviderID %q environment changed during authentication: started=%d current=%d; revalidate the current configuration", binding.AIProviderID, envVersion, current)
	}
	return nil
}

var authURLPattern = regexp.MustCompile(`https?://[^\s<>"\x1b]+`)

func (s *Service) addLink(record *attempt, raw, message string) {
	parsed, err := url.Parse(strings.TrimRight(raw, "),.;'"))
	if err != nil || parsed.Host == "" || (parsed.Scheme != "https" && parsed.Scheme != "http") {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, link := range record.view.Links {
		if link.URL == parsed.String() {
			return
		}
	}
	record.view.Links = append(record.view.Links, model.AIProviderAuthLink{URL: parsed.String(), Message: message})
}

func (s *Service) Read(aiProviderID, attemptID string) (model.AIProviderAuthAttempt, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneLocked()
	record := s.attempts[aiProviderID]
	if record == nil || record.view.ID != attemptID {
		return model.AIProviderAuthAttempt{}, fmt.Errorf("AI Provider authentication attempt %q does not exist for %q", attemptID, aiProviderID)
	}
	return s.snapshotLocked(record), nil
}

func (s *Service) Cancel(aiProviderID, attemptID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	record := s.attempts[aiProviderID]
	if record == nil || record.view.ID != attemptID {
		return fmt.Errorf("AI Provider authentication attempt %q does not exist for %q", attemptID, aiProviderID)
	}
	if record.cancel != nil {
		record.cancel()
	}
	return nil
}

func (s *Service) CancelAIProvider(ctx context.Context, aiProviderID string) error {
	s.mu.Lock()
	record := s.attempts[aiProviderID]
	if record == nil || record.cancel == nil {
		s.mu.Unlock()
		return nil
	}
	record.cancel()
	done := record.done
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("wait for AIProviderID %q authentication to stop failed: %w", aiProviderID, ctx.Err())
	}
}

func (s *Service) snapshotLocked(record *attempt) model.AIProviderAuthAttempt {
	view := record.view
	view.Links = append([]model.AIProviderAuthLink(nil), view.Links...)
	return view
}

func (s *Service) pruneLocked() {
	cutoff := time.Now().Add(-5 * time.Minute).UnixMilli()
	for aiProviderID, record := range s.attempts {
		if record.cancel == nil && record.view.FinishedAt < cutoff {
			delete(s.attempts, aiProviderID)
		}
	}
}
