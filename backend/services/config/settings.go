package config

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/aiproviderproxy"
	"github.com/fanlv/quartet/backend/types/model"
)

type SettingsService interface {
	GetSettings() (*model.Settings, error)
	SaveSettings(s *model.Settings) error
	SaveGeneralSettings(update model.GeneralSettingsUpdate) (fileLinkOrigin string, err error)
	SaveLanguage(language string) error
	SaveTitleGenerationAIProvider(config *model.AIProviderRoleConfig) error
	SaveGroupReplyAIProvider(config *model.AIProviderRoleConfig) error
	SaveIMSessionAIProvider(aiProvider *model.IMSessionAIProviderConfig) error
	SaveACPEnvVars(aiProviderID string, entries []model.ACPEnvVarEntry) (version int64, changed bool, err error)
	SaveACPProxyBinding(aiProviderID string, bound bool) (version int64, changed bool, err error)
	StageACPEnvVars(aiProviderID string, entries []model.ACPEnvVarEntry) (int64, error)
	RestoreACPEnvState(aiProviderID string, expectedVersion int64, entries []model.ACPEnvVarEntry, version int64) error
	SaveAIProviderPrefs(aiProviderID string, prefs model.AIProviderPrefs) error
	ClearAIProviderSettings(aiProviderID string) error
	GetACPEnvVars(aiProviderType string) map[string]string
	GetACPEnvVersion(aiProviderType string) int64
	GetLarkConfig() (appID, appSecret string)
	GetLarkIMSenderIDs() (adminSenderID, sophiaSenderID string)
	GetIMConfig() (agentID string, aiProvider *model.IMSessionAIProviderConfig)
	GetGroupReplyAIProvider() *model.AIProviderRoleConfig

	// WeChat admin whitelist — populated via scan-to-login + first-contact
	// approval (see doc_wechat_integration.md §5.1). WeChat does not have a
	// bot identity concept comparable to Lark's sophia_sender_id, so there
	// is no matching "GetWeChatBotID" method — group chats are unsupported
	// in WeChat anyway (iLink bot_type=3 is P2P only).
	GetWeChatAdminIDs() []string
	AddWeChatAdminID(id string) error
	RemoveWeChatAdminID(id string) error
}

type settingsServiceImpl struct {
	repo              repository.SettingsRepo
	aiProviderCatalog *catalog.Service
	proxyAddress      func() string
	// settingsMu serialises every read-modify-write sequence so independent
	// AI Provider-role endpoints and stale general-settings pages cannot overwrite
	// one another.
	// The repo has its own RWMutex that makes each Get/Save atomic, but
	// that is not enough for compound operations.
	settingsMu sync.Mutex
}

func NewSettingsService(proxyAddress func() string) (SettingsService, error) {
	repo, err := repository.NewSettingsRepo()
	if err != nil {
		return nil, err
	}
	aiProviderCatalog, err := catalog.NewService()
	if err != nil {
		return nil, err
	}
	return &settingsServiceImpl{repo: repo, aiProviderCatalog: aiProviderCatalog, proxyAddress: proxyAddress}, nil
}

func (s *settingsServiceImpl) GetSettings() (*model.Settings, error) {
	settings, err := s.repo.Get()
	if err != nil {
		return nil, err
	}
	normalizeACPEnvVars(settings)
	normalizeAIProviderPrefs(settings)
	return settings, nil
}

func (s *settingsServiceImpl) SaveSettings(settings *model.Settings) error {
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	current, err := s.repo.Get()
	if err != nil {
		return err
	}
	if current != nil {
		// The generic settings form does not own WeChat admin-whitelist edits;
		// those go through Add/RemoveWeChatAdminID. Preserve the latest
		// whitelist here so a stale web snapshot cannot overwrite a concurrent
		// IM-triggered admin add/remove.
		settings.WeChatAdminIDs = append([]string(nil), current.WeChatAdminIDs...)
		// The language preference has its own endpoint (SaveLanguage), so a
		// stale general-settings form must not roll it back.
		settings.Language = current.Language
		settings.FileLinkOrigin = current.FileLinkOrigin
		// AI Provider role settings have dedicated owners. Preserve the latest
		// service-side values so an old or concurrently opened general page
		// cannot overwrite them with a stale snapshot.
		settings.TitleGenerationAIProvider = cloneAIProviderRoleConfig(current.TitleGenerationAIProvider)
		settings.GroupReplyAIProvider = cloneAIProviderRoleConfig(current.GroupReplyAIProvider)
		settings.IMSessionAIProvider = cloneIMSessionAIProviderConfig(current.IMSessionAIProvider)
		settings.ACPEnvVars = cloneACPEnvVarMap(current.ACPEnvVars)
		settings.ACPEnvVersions = cloneInt64Map(current.ACPEnvVersions)
		settings.ACPProxyBindings = maps.Clone(current.ACPProxyBindings)
		settings.AIProviderPrefs = cloneAIProviderPrefsMap(current.AIProviderPrefs)
	}
	normalizeACPEnvVars(settings)
	normalizeAIProviderPrefs(settings)
	return s.repo.Save(settings)
}

var ErrInvalidFileLinkOrigin = errors.New("file_link_origin must be an HTTP or HTTPS origin, such as https://example.com")

func normalizeFileLinkOrigin(origin string) (string, error) {
	origin = strings.TrimSpace(origin)
	if origin == "" {
		return "", nil
	}
	parsed, err := url.Parse(origin)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.Hostname() == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery ||
		strings.Contains(origin, "#") || (parsed.EscapedPath() != "" && parsed.EscapedPath() != "/") {
		return "", ErrInvalidFileLinkOrigin
	}
	if port := parsed.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return "", ErrInvalidFileLinkOrigin
		}
	}
	return (&url.URL{Scheme: parsed.Scheme, Host: parsed.Host}).String(), nil
}

func (s *settingsServiceImpl) SaveGeneralSettings(update model.GeneralSettingsUpdate) (string, error) {
	if update.FileLinkOrigin != nil {
		origin, err := normalizeFileLinkOrigin(*update.FileLinkOrigin)
		if err != nil {
			return "", err
		}
		update.FileLinkOrigin = &origin
	}

	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return "", err
	}
	settings.AvatarURL = update.AvatarURL
	settings.EndHookScript = update.EndHookScript
	settings.EndHookSkipWhenWatched = &update.EndHookSkipWhenWatched
	if update.FileLinkOrigin != nil {
		settings.FileLinkOrigin = *update.FileLinkOrigin
	}
	return settings.FileLinkOrigin, s.repo.Save(settings)
}

// SaveLanguage persists the interface language preference. Only the languages
// the frontend actually ships are accepted.
func (s *settingsServiceImpl) SaveLanguage(language string) error {
	normalized := strings.ToLower(strings.TrimSpace(language))
	if normalized != "zh" && normalized != "en" {
		return fmt.Errorf("unsupported language %q: supported values are \"zh\" and \"en\"", language)
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	settings.Language = normalized
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) validateEnvironmentAIProvider(aiProviderID string) error {
	if aiProviderID == "" {
		return fmt.Errorf("AIProviderID is required")
	}
	entry, found, err := s.findAIProvider(context.Background(), aiProviderID)
	if err != nil {
		return fmt.Errorf("validate ACP environment AIProviderID %q failed: %w", aiProviderID, err)
	}
	if !found {
		return fmt.Errorf("validate ACP environment AIProviderID %q failed: AI Provider does not exist", aiProviderID)
	}
	if err := validateAIProviderRoleEntry(entry, false); err != nil {
		return fmt.Errorf("validate ACP environment AIProviderID %q failed: %w", aiProviderID, err)
	}
	return nil
}

func (s *settingsServiceImpl) SaveACPEnvVars(
	aiProviderID string,
	entries []model.ACPEnvVarEntry,
) (int64, bool, error) {
	aiProviderID = strings.TrimSpace(aiProviderID)
	if err := s.validateEnvironmentAIProvider(aiProviderID); err != nil {
		return 0, false, err
	}
	next := normalizeEnvEntries(entries)

	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return 0, false, err
	}
	normalizeACPEnvVars(settings)
	if settings.ACPEnvVars == nil {
		settings.ACPEnvVars = make(map[string][]model.ACPEnvVarEntry)
	}
	if settings.ACPEnvVersions == nil {
		settings.ACPEnvVersions = make(map[string]int64)
	}
	current := normalizeEnvEntries(settings.ACPEnvVars[aiProviderID])
	configChanged := !envEntrySlicesEqual(current, next)
	effectiveChanged := !effectiveEnvEqual(current, next)
	if !configChanged {
		return settings.ACPEnvVersions[aiProviderID], false, nil
	}
	if len(next) == 0 {
		delete(settings.ACPEnvVars, aiProviderID)
	} else {
		settings.ACPEnvVars[aiProviderID] = next
	}
	if effectiveChanged {
		settings.ACPEnvVersions[aiProviderID]++
	}
	if err := s.repo.Save(settings); err != nil {
		return 0, false, err
	}
	return settings.ACPEnvVersions[aiProviderID], effectiveChanged, nil
}

func (s *settingsServiceImpl) SaveACPProxyBinding(aiProviderID string, bound bool) (int64, bool, error) {
	aiProviderID = strings.TrimSpace(aiProviderID)
	if err := s.validateEnvironmentAIProvider(aiProviderID); err != nil {
		return 0, false, err
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return 0, false, err
	}
	if settings.ACPProxyBindings[aiProviderID] == bound {
		return settings.ACPEnvVersions[aiProviderID], false, nil
	}
	if bound {
		if settings.ACPProxyBindings == nil {
			settings.ACPProxyBindings = make(map[string]bool)
		}
		settings.ACPProxyBindings[aiProviderID] = true
	} else {
		delete(settings.ACPProxyBindings, aiProviderID)
	}
	if settings.ACPEnvVersions == nil {
		settings.ACPEnvVersions = make(map[string]int64)
	}
	settings.ACPEnvVersions[aiProviderID]++
	if err := s.repo.Save(settings); err != nil {
		return 0, false, err
	}
	return settings.ACPEnvVersions[aiProviderID], true, nil
}

// StageACPEnvVars persists environment settings for an identity that is being
// created or restored but is not active in the catalog yet. The management
// transaction either publishes the catalog record immediately afterwards or
// calls ClearAIProviderSettings on failure.
func (s *settingsServiceImpl) StageACPEnvVars(
	aiProviderID string,
	entries []model.ACPEnvVarEntry,
) (int64, error) {
	aiProviderID = strings.TrimSpace(aiProviderID)
	if aiProviderID == "" {
		return 0, fmt.Errorf("AIProviderID is required")
	}
	next := normalizeEnvEntries(entries)
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return 0, err
	}
	if settings.ACPEnvVars == nil {
		settings.ACPEnvVars = make(map[string][]model.ACPEnvVarEntry)
	}
	if settings.ACPEnvVersions == nil {
		settings.ACPEnvVersions = make(map[string]int64)
	}
	if len(next) == 0 {
		delete(settings.ACPEnvVars, aiProviderID)
	} else {
		settings.ACPEnvVars[aiProviderID] = next
	}
	settings.ACPEnvVersions[aiProviderID]++
	if err := s.repo.Save(settings); err != nil {
		return 0, err
	}
	return settings.ACPEnvVersions[aiProviderID], nil
}

func (s *settingsServiceImpl) RestoreACPEnvState(
	aiProviderID string,
	expectedVersion int64,
	entries []model.ACPEnvVarEntry,
	version int64,
) error {
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	if settings.ACPEnvVersions[aiProviderID] != expectedVersion {
		return fmt.Errorf(
			"restore AI Provider environment rejected because the configuration changed concurrently: AIProviderID=%q expectedVersion=%d currentVersion=%d",
			aiProviderID,
			expectedVersion,
			settings.ACPEnvVersions[aiProviderID],
		)
	}
	if len(entries) == 0 {
		delete(settings.ACPEnvVars, aiProviderID)
	} else {
		if settings.ACPEnvVars == nil {
			settings.ACPEnvVars = make(map[string][]model.ACPEnvVarEntry)
		}
		settings.ACPEnvVars[aiProviderID] = cloneACPEnvVarEntries(entries)
	}
	if version == 0 {
		delete(settings.ACPEnvVersions, aiProviderID)
	} else {
		settings.ACPEnvVersions[aiProviderID] = version
	}
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) SaveAIProviderPrefs(aiProviderID string, prefs model.AIProviderPrefs) error {
	aiProviderID = strings.TrimSpace(aiProviderID)
	if aiProviderID == "" {
		return fmt.Errorf("AIProviderID is required")
	}
	entry, found, err := s.findAIProvider(context.Background(), aiProviderID)
	if err != nil {
		return fmt.Errorf("validate AI Provider defaults AIProviderID %q failed: %w", aiProviderID, err)
	}
	if !found {
		return fmt.Errorf("validate AI Provider defaults AIProviderID %q failed: AI Provider does not exist", aiProviderID)
	}
	if err := validateAIProviderRoleEntry(entry, false); err != nil {
		return fmt.Errorf("validate AI Provider defaults AIProviderID %q failed: %w", aiProviderID, err)
	}
	if err := s.validateAIProviderAvailable(entry); err != nil {
		return fmt.Errorf("validate AI Provider defaults AIProviderID %q failed: %w", aiProviderID, err)
	}

	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	if settings.AIProviderPrefs == nil {
		settings.AIProviderPrefs = make(map[string]model.AIProviderPrefs)
	}
	resolved, _, _ := s.findAIProvider(context.Background(), aiProviderID)
	if resolved.Command != "" && resolved.Command != aiProviderID {
		delete(settings.AIProviderPrefs, resolved.Command)
	}
	if resolved.Bin != "" && resolved.Bin != aiProviderID {
		delete(settings.AIProviderPrefs, resolved.Bin)
	}
	prefs.FavoriteModelIDs = uniqueStrings(prefs.FavoriteModelIDs)
	if aiProviderPrefsEmpty(prefs) {
		delete(settings.AIProviderPrefs, aiProviderID)
	} else {
		settings.AIProviderPrefs[aiProviderID] = prefs
	}
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) ClearAIProviderSettings(aiProviderID string) error {
	aiProviderID = strings.TrimSpace(aiProviderID)
	if aiProviderID == "" {
		return fmt.Errorf("AIProviderID is required")
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	keys := probe.ACPAIProviderEnvLookupKeys(aiProviderID)
	if len(keys) == 0 {
		keys = []string{aiProviderID}
	}
	for _, key := range keys {
		delete(settings.ACPEnvVars, key)
		delete(settings.ACPEnvVersions, key)
		delete(settings.ACPProxyBindings, key)
		delete(settings.AIProviderPrefs, key)
	}
	if settings.TitleGenerationAIProvider != nil && settings.TitleGenerationAIProvider.AIProviderID == aiProviderID {
		settings.TitleGenerationAIProvider = nil
	}
	if settings.GroupReplyAIProvider != nil && settings.GroupReplyAIProvider.AIProviderID == aiProviderID {
		settings.GroupReplyAIProvider = nil
	}
	if settings.IMSessionAIProvider != nil && settings.IMSessionAIProvider.AIProviderID == aiProviderID {
		settings.IMSessionAIProvider = nil
	}
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) SaveTitleGenerationAIProvider(config *model.AIProviderRoleConfig) error {
	return s.saveOneShotAIProvider(config, "title generation", func(settings *model.Settings, config *model.AIProviderRoleConfig) {
		settings.TitleGenerationAIProvider = config
	})
}

func (s *settingsServiceImpl) SaveGroupReplyAIProvider(config *model.AIProviderRoleConfig) error {
	return s.saveOneShotAIProvider(config, "group reply", func(settings *model.Settings, config *model.AIProviderRoleConfig) {
		settings.GroupReplyAIProvider = config
	})
}

func (s *settingsServiceImpl) saveOneShotAIProvider(
	config *model.AIProviderRoleConfig,
	role string,
	apply func(*model.Settings, *model.AIProviderRoleConfig),
) error {
	next := cloneAIProviderRoleConfig(config)
	if next != nil {
		next.AIProviderID = strings.TrimSpace(next.AIProviderID)
	}
	aiProviderID := ""
	if next != nil {
		aiProviderID = next.AIProviderID
	}
	if aiProviderID == "" {
		next = nil
	} else {
		entry, found, err := s.findAIProvider(context.Background(), aiProviderID)
		if err != nil {
			return fmt.Errorf("validate %s AI Provider %q failed: %w", role, aiProviderID, err)
		}
		if !found {
			return fmt.Errorf("validate %s AI Provider failed: AIProviderID %q does not exist", role, aiProviderID)
		}
		if err := validateAIProviderRoleEntry(entry, true); err != nil {
			return fmt.Errorf("validate %s AI Provider %q failed: %w", role, aiProviderID, err)
		}
		if err := s.validateAIProviderAvailable(entry); err != nil {
			return fmt.Errorf("validate %s AI Provider %q failed: %w", role, aiProviderID, err)
		}
	}

	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	apply(settings, next)
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) SaveIMSessionAIProvider(aiProvider *model.IMSessionAIProviderConfig) error {
	next := cloneIMSessionAIProviderConfig(aiProvider)
	if next != nil {
		next.AIProviderID = strings.TrimSpace(next.AIProviderID)
		if next.AIProviderID == "" {
			next = nil
		} else {
			entry, found, err := s.findAIProvider(context.Background(), next.AIProviderID)
			if err != nil {
				return fmt.Errorf("validate IM session AI Provider %q failed: %w", next.AIProviderID, err)
			}
			if !found {
				return fmt.Errorf("validate IM session AI Provider failed: AIProviderID %q does not exist", next.AIProviderID)
			}
			if err := validateAIProviderRoleEntry(entry, false); err != nil {
				return fmt.Errorf("validate IM session AI Provider %q failed: %w", next.AIProviderID, err)
			}
			if err := s.validateAIProviderAvailable(entry); err != nil {
				return fmt.Errorf("validate IM session AI Provider %q failed: %w", next.AIProviderID, err)
			}
		}
	}

	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	settings.IMSessionAIProvider = next
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) GetACPEnvVars(aiProviderType string) map[string]string {
	settings, err := s.repo.Get()
	if err != nil || settings == nil {
		return nil
	}
	normalizeACPEnvVars(settings)
	result := effectiveEnvMap(envVarsForAIProvider(settings.ACPEnvVars, aiProviderType))
	if settings.ACPProxyBindings[probe.ACPAIProviderEnvKey(aiProviderType)] && s.proxyAddress != nil {
		return aiproviderproxy.ApplyEnv(result, s.proxyAddress())
	}
	if len(result) == 0 {
		return nil
	}
	return result
}

func (s *settingsServiceImpl) GetACPEnvVersion(aiProviderType string) int64 {
	settings, err := s.repo.Get()
	if err != nil || settings == nil {
		return 0
	}
	aiProviderID := probe.ACPAIProviderEnvKey(aiProviderType)
	return settings.ACPEnvVersions[aiProviderID]
}

func normalizeACPEnvVars(settings *model.Settings) {
	if settings == nil || len(settings.ACPEnvVars) == 0 {
		return
	}
	type envSource struct {
		savedKey string
		envKey   string
		entries  []model.ACPEnvVarEntry
		priority int
	}
	sources := make([]envSource, 0, len(settings.ACPEnvVars))
	for savedKey, entries := range settings.ACPEnvVars {
		envKey, priority := probe.ACPAIProviderEnvKeyPriority(savedKey)
		sources = append(sources, envSource{
			savedKey: savedKey,
			envKey:   envKey,
			entries:  entries,
			priority: priority,
		})
	}
	sort.Slice(sources, func(i, j int) bool {
		if sources[i].envKey != sources[j].envKey {
			return sources[i].envKey < sources[j].envKey
		}
		if sources[i].priority != sources[j].priority {
			return sources[i].priority > sources[j].priority
		}
		return sources[i].savedKey < sources[j].savedKey
	})
	normalized := make(map[string][]model.ACPEnvVarEntry)
	seen := make(map[string]map[string]bool)
	for _, source := range sources {
		if seen[source.envKey] == nil {
			seen[source.envKey] = make(map[string]bool)
		}
		for _, entry := range source.entries {
			if entry.Key == "" || seen[source.envKey][entry.Key] {
				continue
			}
			seen[source.envKey][entry.Key] = true
			normalized[source.envKey] = append(normalized[source.envKey], entry)
		}
	}
	settings.ACPEnvVars = normalized
}

func normalizeAIProviderPrefs(settings *model.Settings) {
	if settings == nil || len(settings.AIProviderPrefs) == 0 {
		return
	}
	type source struct {
		key          string
		aiProviderID string
		priority     int
		prefs        model.AIProviderPrefs
	}
	sources := make([]source, 0, len(settings.AIProviderPrefs))
	for key, prefs := range settings.AIProviderPrefs {
		aiProviderID, priority := probe.ACPAIProviderEnvKeyPriority(key)
		sources = append(sources, source{key: key, aiProviderID: aiProviderID, priority: priority, prefs: prefs})
	}
	sort.Slice(sources, func(i, j int) bool {
		if sources[i].aiProviderID != sources[j].aiProviderID {
			return sources[i].aiProviderID < sources[j].aiProviderID
		}
		if sources[i].priority != sources[j].priority {
			return sources[i].priority > sources[j].priority
		}
		return sources[i].key < sources[j].key
	})
	normalized := make(map[string]model.AIProviderPrefs)
	for _, source := range sources {
		current := normalized[source.aiProviderID]
		current.FavoriteModelIDs = uniqueStrings(append(current.FavoriteModelIDs, source.prefs.FavoriteModelIDs...))
		if current.DefaultModelID == "" {
			current.DefaultModelID = source.prefs.DefaultModelID
		}
		if current.DefaultMode == "" {
			current.DefaultMode = source.prefs.DefaultMode
		}
		if current.DefaultThoughtLevel == "" {
			current.DefaultThoughtLevel = source.prefs.DefaultThoughtLevel
		}
		normalized[source.aiProviderID] = current
	}
	settings.AIProviderPrefs = normalized
}

func envVarsForAIProvider(envMap map[string][]model.ACPEnvVarEntry, aiProviderType string) []model.ACPEnvVarEntry {
	type source struct {
		key      string
		entries  []model.ACPEnvVarEntry
		priority int
	}
	var sources []source
	for _, key := range probe.ACPAIProviderEnvLookupKeys(aiProviderType) {
		if entries := envMap[key]; len(entries) > 0 {
			_, keyPriority := probe.ACPAIProviderEnvKeyPriority(key)
			sources = append(sources, source{key: key, entries: entries, priority: keyPriority})
		}
	}
	sort.Slice(sources, func(i, j int) bool {
		if sources[i].priority != sources[j].priority {
			return sources[i].priority > sources[j].priority
		}
		return sources[i].key < sources[j].key
	})
	var out []model.ACPEnvVarEntry
	seen := make(map[string]bool)
	for _, source := range sources {
		for _, entry := range source.entries {
			if entry.Key == "" || seen[entry.Key] {
				continue
			}
			seen[entry.Key] = true
			out = append(out, entry)
		}
	}
	return out
}

func cloneACPEnvVarEntries(in []model.ACPEnvVarEntry) []model.ACPEnvVarEntry {
	if len(in) == 0 {
		return nil
	}
	out := make([]model.ACPEnvVarEntry, len(in))
	copy(out, in)
	return out
}

func cloneACPEnvVarMap(in map[string][]model.ACPEnvVarEntry) map[string][]model.ACPEnvVarEntry {
	if in == nil {
		return nil
	}
	out := make(map[string][]model.ACPEnvVarEntry, len(in))
	for key, entries := range in {
		out[key] = cloneACPEnvVarEntries(entries)
	}
	return out
}

func cloneInt64Map(in map[string]int64) map[string]int64 {
	if in == nil {
		return nil
	}
	out := make(map[string]int64, len(in))
	for key, value := range in {
		out[key] = value
	}
	return out
}

func cloneAIProviderPrefsMap(in map[string]model.AIProviderPrefs) map[string]model.AIProviderPrefs {
	if in == nil {
		return nil
	}
	out := make(map[string]model.AIProviderPrefs, len(in))
	for key, prefs := range in {
		prefs.FavoriteModelIDs = append([]string(nil), prefs.FavoriteModelIDs...)
		out[key] = prefs
	}
	return out
}

func normalizeEnvEntries(entries []model.ACPEnvVarEntry) []model.ACPEnvVarEntry {
	out := make([]model.ACPEnvVarEntry, 0, len(entries))
	seen := make(map[string]bool, len(entries))
	for _, entry := range entries {
		entry.Key = strings.TrimSpace(entry.Key)
		if entry.Key == "" || seen[entry.Key] {
			continue
		}
		seen[entry.Key] = true
		out = append(out, entry)
	}
	return out
}

func envEntrySlicesEqual(a, b []model.ACPEnvVarEntry) bool {
	if len(a) != len(b) {
		return false
	}
	for index := range a {
		if a[index] != b[index] {
			return false
		}
	}
	return true
}

func effectiveEnvEqual(a, b []model.ACPEnvVarEntry) bool {
	return stringMapEqual(effectiveEnvMap(a), effectiveEnvMap(b))
}

func effectiveEnvMap(entries []model.ACPEnvVarEntry) map[string]string {
	result := make(map[string]string)
	for _, entry := range entries {
		if entry.Enabled && entry.Key != "" {
			result[entry.Key] = entry.Value
		}
	}
	return result
}

func stringMapEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for key, value := range a {
		if b[key] != value {
			return false
		}
	}
	return true
}

func uniqueStrings(values []string) []string {
	seen := make(map[string]bool, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

func aiProviderPrefsEmpty(prefs model.AIProviderPrefs) bool {
	return len(prefs.FavoriteModelIDs) == 0 &&
		prefs.DefaultModelID == "" &&
		prefs.DefaultMode == "" &&
		prefs.DefaultThoughtLevel == ""
}

func (s *settingsServiceImpl) findAIProvider(ctx context.Context, identifier string) (catalog.ResolvedAIProvider, bool, error) {
	if s.aiProviderCatalog == nil {
		if builtin, ok := catalog.ResolveBuiltin(identifier); ok {
			binding := catalog.BindingForBuiltin(builtin)
			return catalog.ResolvedAIProvider{
				AIProviderID:          builtin.AIProviderID,
				Revision:              binding.Revision,
				RuntimeKey:            binding.RuntimeKey,
				Definition:            binding.Definition,
				Command:               builtin.Command,
				Bin:                   builtin.Bin,
				SupportsHeadlessPrint: builtin.SupportsHeadlessPrint,
				Deprecated:            builtin.Deprecated,
				Lifecycle:             model.AIProviderLifecycleActive,
			}, true, nil
		}
		return catalog.ResolvedAIProvider{}, false, nil
	}
	return s.aiProviderCatalog.Resolve(ctx, identifier)
}

func validateAIProviderRoleEntry(entry catalog.ResolvedAIProvider, requireHeadless bool) error {
	if entry.Deprecated {
		return fmt.Errorf("AI Provider is deprecated")
	}
	if entry.Lifecycle != model.AIProviderLifecycleActive {
		return fmt.Errorf("AI Provider lifecycle is %q, want %q", entry.Lifecycle, model.AIProviderLifecycleActive)
	}
	if requireHeadless && !entry.SupportsHeadlessPrint {
		return fmt.Errorf("AI Provider does not support one-shot text generation")
	}
	return nil
}

func (s *settingsServiceImpl) validateAIProviderAvailable(entry catalog.ResolvedAIProvider) error {
	status := (aiproviderinstall.Checker{}).Check(aiproviderinstall.Definition{
		Bin:        entry.Definition.Bin,
		ACPProgram: entry.Definition.ACPProgram,
	})
	if !status.Installed {
		return fmt.Errorf("AI Provider is not installed: %s", status.Error)
	}
	settings, err := s.repo.Get()
	if err != nil {
		return fmt.Errorf("read AI Provider environment version failed: %w", err)
	}
	envVersion := settings.ACPEnvVersions[entry.AIProviderID]
	validation, matched := probe.CachedAIProviderValidation(entry.AIProviderID, entry.Revision, envVersion)
	if !matched {
		return fmt.Errorf(
			"AI Provider availability is pending validation: AIProviderID=%q revision=%q envVersion=%d",
			entry.AIProviderID,
			entry.Revision,
			envVersion,
		)
	}
	if !validation.Success {
		return fmt.Errorf(
			"AI Provider is unavailable: AIProviderID=%q revision=%q envVersion=%d error=%s",
			entry.AIProviderID,
			entry.Revision,
			envVersion,
			validation.Error,
		)
	}
	return nil
}

func cloneAIProviderRoleConfig(in *model.AIProviderRoleConfig) *model.AIProviderRoleConfig {
	if in == nil {
		return nil
	}
	out := *in
	return &out
}

func cloneIMSessionAIProviderConfig(in *model.IMSessionAIProviderConfig) *model.IMSessionAIProviderConfig {
	if in == nil {
		return nil
	}
	out := *in
	return &out
}

func (s *settingsServiceImpl) GetLarkConfig() (appID, appSecret string) {
	settings, err := s.repo.Get()
	if err != nil {
		logger.Error("[settings] GetLarkConfig: read failed: %v", err)
		return "", ""
	}
	return settings.LarkAppID, settings.LarkAppSecret
}

func (s *settingsServiceImpl) GetLarkIMSenderIDs() (adminSenderID, sophiaSenderID string) {
	settings, err := s.repo.Get()
	if err != nil {
		logger.Error("[settings] GetLarkIMSenderIDs: read failed: %v", err)
		return "", ""
	}
	return settings.LarkIMAdminSenderID, settings.LarkIMSophiaSenderID
}

func (s *settingsServiceImpl) GetIMConfig() (agentID string, aiProvider *model.IMSessionAIProviderConfig) {
	settings, err := s.GetSettings()
	if err != nil {
		logger.Error("[settings] GetIMConfig: read failed: %v", err)
		return "", nil
	}
	return settings.IMAgentID, cloneIMSessionAIProviderConfig(settings.IMSessionAIProvider)
}

func (s *settingsServiceImpl) GetGroupReplyAIProvider() *model.AIProviderRoleConfig {
	settings, err := s.GetSettings()
	if err != nil {
		logger.Error("[settings] GetGroupReplyAIProvider: read failed: %v", err)
		return nil
	}
	return cloneAIProviderRoleConfig(settings.GroupReplyAIProvider)
}

func (s *settingsServiceImpl) GetWeChatAdminIDs() []string {
	settings, err := s.repo.Get()
	if err != nil {
		logger.Error("[settings] GetWeChatAdminIDs: read failed: %v", err)
		return nil
	}
	if len(settings.WeChatAdminIDs) == 0 {
		return nil
	}
	out := make([]string, 0, len(settings.WeChatAdminIDs))
	for _, id := range settings.WeChatAdminIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func (s *settingsServiceImpl) AddWeChatAdminID(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	for _, existing := range settings.WeChatAdminIDs {
		if strings.TrimSpace(existing) == id {
			return nil
		}
	}
	settings.WeChatAdminIDs = append(settings.WeChatAdminIDs, id)
	return s.repo.Save(settings)
}

func (s *settingsServiceImpl) RemoveWeChatAdminID(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	settings, err := s.repo.Get()
	if err != nil {
		return err
	}
	filtered := make([]string, 0, len(settings.WeChatAdminIDs))
	for _, existing := range settings.WeChatAdminIDs {
		if strings.TrimSpace(existing) == id {
			continue
		}
		filtered = append(filtered, existing)
	}
	settings.WeChatAdminIDs = filtered
	return s.repo.Save(settings)
}
