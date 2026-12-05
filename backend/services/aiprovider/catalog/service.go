package catalog

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/repository"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/types/model"
)

type Entry struct {
	Source  model.AIProviderCatalogSource
	Builtin *BuiltinAIProvider
	Custom  *model.CustomAIProvider
}

type ResolvedAIProvider struct {
	AIProviderID          string
	Revision              string
	RuntimeKey            string
	Definition            model.AIProviderRuntimeDefinition
	Command               string
	Bin                   string
	SupportsHeadlessPrint bool
	Deprecated            bool
	Lifecycle             model.AIProviderLifecycle
}

type Service struct {
	repo AIProviderCatalogRepository
	mu   sync.Mutex
}

type AIProviderCatalogRepository interface {
	Load(ctx context.Context) (*model.AIProviderCatalogSnapshot, error)
	Save(ctx context.Context, snapshot *model.AIProviderCatalogSnapshot) error
}

type CustomMutation func(current []model.CustomAIProvider) ([]model.CustomAIProvider, error)

func NewService() (*Service, error) {
	repo, err := repository.NewAIProviderCatalogRepo()
	if err != nil {
		return nil, fmt.Errorf("create AI Provider catalog repository failed: %w", err)
	}
	service := &Service{repo: repo}
	ctx := context.Background()
	if err := ValidateBuiltins(); err != nil {
		return nil, fmt.Errorf("validate built-in AI Provider catalog failed: %w", err)
	}
	if err := service.reconcileBuiltinRevisions(ctx); err != nil {
		return nil, fmt.Errorf("retain built-in AI Provider runtime revisions failed: %w", err)
	}
	if err := service.Validate(ctx); err != nil {
		return nil, err
	}
	return service, nil
}

// Builtins returns the supported built-in entries in selector order.
func (s *Service) Builtins() []BuiltinAIProvider {
	return BuiltinSnapshot()
}

// Custom returns the persisted custom entries in creation order.
func (s *Service) Custom(ctx context.Context) ([]model.CustomAIProvider, error) {
	snapshot, err := s.repo.Load(ctx)
	if err != nil {
		return nil, err
	}
	if err := validateCustomAIProviders(snapshot.AIProviders); err != nil {
		return nil, err
	}
	return cloneCustomAIProviders(snapshot.AIProviders), nil
}

func (s *Service) BuiltinRevisions(ctx context.Context, aiProviderID string) ([]model.AIProviderRuntimeRevision, error) {
	snapshot, err := s.repo.Load(ctx)
	if err != nil {
		return nil, err
	}
	revisions := snapshot.BuiltinRevisions[aiProviderID]
	return cloneRuntimeRevisions(revisions), nil
}

// List returns built-ins first and persisted custom entries second.
func (s *Service) List(ctx context.Context) ([]Entry, error) {
	custom, err := s.Custom(ctx)
	if err != nil {
		return nil, err
	}
	builtins := s.Builtins()
	entries := make([]Entry, 0, len(builtins)+len(custom))
	for index := range builtins {
		aiProvider := builtins[index]
		entries = append(entries, Entry{
			Source:  model.AIProviderCatalogSourceBuiltin,
			Builtin: &aiProvider,
		})
	}
	for index := range custom {
		aiProvider := custom[index]
		if aiProvider.Lifecycle == model.AIProviderLifecycleDeleted {
			continue
		}
		entries = append(entries, Entry{
			Source: model.AIProviderCatalogSourceCustom,
			Custom: &aiProvider,
		})
	}
	return entries, nil
}

func (s *Service) ListItems(ctx context.Context) ([]model.AIProviderCatalogItem, error) {
	entries, err := s.List(ctx)
	if err != nil {
		return nil, err
	}
	items := make([]model.AIProviderCatalogItem, 0, len(entries))
	for _, entry := range entries {
		switch entry.Source {
		case model.AIProviderCatalogSourceBuiltin:
			if entry.Builtin == nil {
				return nil, fmt.Errorf("built-in AI Provider catalog entry is nil")
			}
			aiProvider := entry.Builtin
			platform := aiproviderinstall.CurrentPlatform()
			identifiers := []model.AIProviderCatalogIdentifier{{
				Kind:  string(IdentifierKindEnvKey),
				Value: aiProvider.EnvKey,
			}}
			for _, identifier := range aiProvider.HistoricalIdentifiers {
				identifiers = append(identifiers, model.AIProviderCatalogIdentifier{
					Kind:  string(identifier.Kind),
					Value: identifier.Value,
				})
			}
			items = append(items, model.AIProviderCatalogItem{
				AIProviderID:          aiProvider.AIProviderID,
				Source:                model.AIProviderCatalogSourceBuiltin,
				DisplayName:           aiProvider.DisplayName,
				IconURL:               aiProvider.IconURL,
				Definition:            aiProvider.RuntimeDefinition(),
				CLIExecutableEnv:      aiProvider.CLIExecutableEnv,
				HistoricalIdentifiers: identifiers,
				SupportsHeadlessPrint: aiProvider.SupportsHeadlessPrint,
				Deprecated:            aiProvider.Deprecated,
				Lifecycle:             model.AIProviderLifecycleActive,
				InstallMethod:         string(aiProvider.Install.Method),
				InstallCommands:       aiProvider.Install.StepDisplays(platform),
				UninstallCommands:     aiProvider.Install.UninstallStepDisplays(platform),
				InstallInstructions:   aiProvider.Install.Instructions,
				AutoInstallable:       aiProvider.Install.AutoInstallable(platform),
				AutoUninstallable:     aiProvider.Install.AutoUninstallable(platform),
			})
		case model.AIProviderCatalogSourceCustom:
			if entry.Custom == nil {
				return nil, fmt.Errorf("custom AI Provider catalog entry is nil")
			}
			aiProvider := entry.Custom
			items = append(items, model.AIProviderCatalogItem{
				AIProviderID:          aiProvider.AIProviderID,
				Source:                model.AIProviderCatalogSourceCustom,
				DisplayName:           aiProvider.DisplayName,
				IconURL:               aiProvider.IconURL,
				Definition:            currentRuntimeDefinition(*aiProvider),
				SupportsHeadlessPrint: aiProvider.SupportsHeadlessPrint,
				Lifecycle:             aiProvider.Lifecycle,
				CurrentRevision:       aiProvider.CurrentRevision,
				DeleteError:           aiProvider.DeleteError,
			})
		default:
			return nil, fmt.Errorf("unknown AI Provider catalog source %q", entry.Source)
		}
	}
	return items, nil
}

func (s *Service) DeletedItems(ctx context.Context) ([]model.AIProviderCatalogItem, error) {
	custom, err := s.Custom(ctx)
	if err != nil {
		return nil, err
	}
	items := make([]model.AIProviderCatalogItem, 0)
	for index := range custom {
		aiProvider := custom[index]
		if aiProvider.Lifecycle != model.AIProviderLifecycleDeleted {
			continue
		}
		items = append(items, model.AIProviderCatalogItem{
			AIProviderID:          aiProvider.AIProviderID,
			Source:                model.AIProviderCatalogSourceCustom,
			DisplayName:           aiProvider.DisplayName,
			IconURL:               aiProvider.IconURL,
			Definition:            currentRuntimeDefinition(aiProvider),
			SupportsHeadlessPrint: aiProvider.SupportsHeadlessPrint,
			Lifecycle:             aiProvider.Lifecycle,
			CurrentRevision:       aiProvider.CurrentRevision,
			Availability:          "deleted",
			DeleteError:           aiProvider.DeleteError,
		})
	}
	return items, nil
}

func (s *Service) Find(ctx context.Context, aiProviderID string) (Entry, bool, error) {
	if builtin, ok := FindBuiltinByID(aiProviderID); ok {
		return Entry{
			Source:  model.AIProviderCatalogSourceBuiltin,
			Builtin: &builtin,
		}, true, nil
	}
	custom, err := s.Custom(ctx)
	if err != nil {
		return Entry{}, false, err
	}
	for index := range custom {
		if custom[index].AIProviderID == aiProviderID {
			aiProvider := custom[index]
			return Entry{
				Source: model.AIProviderCatalogSourceCustom,
				Custom: &aiProvider,
			}, true, nil
		}
	}
	return Entry{}, false, nil
}

// Resolve accepts a stable AIProviderID or a built-in migration identifier and
// returns the current runtime projection. New settings persist ResolvedAIProvider's
// AIProviderID; Command and Bin are resolved only at execution time.
func (s *Service) Resolve(ctx context.Context, identifier string) (ResolvedAIProvider, bool, error) {
	identifier = strings.TrimSpace(identifier)
	if identifier == "" {
		return ResolvedAIProvider{}, false, nil
	}
	if builtin, ok := ResolveBuiltin(identifier); ok {
		binding := BindingForBuiltin(builtin)
		return ResolvedAIProvider{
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
	custom, err := s.Custom(ctx)
	if err != nil {
		return ResolvedAIProvider{}, false, err
	}
	for _, aiProvider := range custom {
		if aiProvider.AIProviderID != identifier {
			continue
		}
		definition := currentRuntimeDefinition(aiProvider)
		binding, bindErr := BindingForCustom(aiProvider, aiProvider.CurrentRevision)
		if bindErr != nil {
			return ResolvedAIProvider{}, false, bindErr
		}
		return ResolvedAIProvider{
			AIProviderID:          aiProvider.AIProviderID,
			Revision:              binding.Revision,
			RuntimeKey:            binding.RuntimeKey,
			Definition:            binding.Definition,
			Command:               strings.Join(append([]string{definition.ACPProgram}, definition.ACPArgs...), " "),
			Bin:                   definition.Bin,
			SupportsHeadlessPrint: aiProvider.SupportsHeadlessPrint,
			Lifecycle:             aiProvider.Lifecycle,
		}, true, nil
	}
	return ResolvedAIProvider{}, false, nil
}

func (s *Service) ResolveBinding(ctx context.Context, identifier, revision string) (model.AIProviderRuntimeBinding, bool, error) {
	identifier = strings.TrimSpace(identifier)
	if identifier == "" {
		return model.AIProviderRuntimeBinding{}, false, nil
	}
	if builtin, ok := ResolveBuiltin(identifier); ok {
		current := BindingForBuiltin(builtin)
		if revision == "" {
			return current, true, nil
		}
		revisions, err := s.BuiltinRevisions(ctx, builtin.AIProviderID)
		if err != nil {
			return model.AIProviderRuntimeBinding{}, false, err
		}
		for _, retained := range revisions {
			if retained.Revision != revision {
				continue
			}
			return model.AIProviderRuntimeBinding{
				AIProviderID: builtin.AIProviderID,
				Revision:     retained.Revision,
				RuntimeKey:   RuntimeKey(builtin.AIProviderID, retained.Revision),
				Definition:   retained.Definition,
			}, true, nil
		}
		return model.AIProviderRuntimeBinding{}, false, fmt.Errorf(
			"built-in AIProviderID %q runtime revision %q is not retained; current=%q",
			builtin.AIProviderID,
			revision,
			current.Revision,
		)
	}
	custom, err := s.Custom(ctx)
	if err != nil {
		return model.AIProviderRuntimeBinding{}, false, err
	}
	for _, aiProvider := range custom {
		if aiProvider.AIProviderID != identifier {
			continue
		}
		binding, err := BindingForCustom(aiProvider, revision)
		if err != nil {
			return model.AIProviderRuntimeBinding{}, false, err
		}
		return binding, true, nil
	}
	return model.AIProviderRuntimeBinding{}, false, nil
}

func (s *Service) ResolveLegacyBinding(ctx context.Context, identifier string) (model.AIProviderRuntimeBinding, bool, error) {
	identifier = strings.TrimSpace(identifier)
	if identifier == "" {
		return model.AIProviderRuntimeBinding{}, false, nil
	}
	if builtin, ok := ResolveBuiltin(identifier); ok {
		binding, err := LegacyBindingForBuiltin(builtin, identifier)
		if err != nil {
			return model.AIProviderRuntimeBinding{}, false, err
		}
		if err := s.retainBuiltinBinding(ctx, binding); err != nil {
			return model.AIProviderRuntimeBinding{}, false, fmt.Errorf(
				"retain built-in AIProviderID %q runtime revision %q failed: %w",
				binding.AIProviderID,
				binding.Revision,
				err,
			)
		}
		return binding, true, nil
	}
	custom, err := s.Custom(ctx)
	if err != nil {
		return model.AIProviderRuntimeBinding{}, false, err
	}
	for _, aiProvider := range custom {
		if aiProvider.AIProviderID != identifier {
			continue
		}
		binding, err := BindingForCustom(aiProvider, aiProvider.CurrentRevision)
		if err != nil {
			return model.AIProviderRuntimeBinding{}, false, err
		}
		return binding, true, nil
	}
	return model.AIProviderRuntimeBinding{}, false, nil
}

// SaveCustom atomically replaces the custom portion after validating the whole
// directory against built-in IDs and definitions. Management flows should
// perform their operation-specific validation first, then commit one complete
// snapshot through this method.
func (s *Service) SaveCustom(ctx context.Context, aiProviders []model.CustomAIProvider) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := validateCustomAIProviders(aiProviders); err != nil {
		return err
	}
	current, err := s.repo.Load(ctx)
	if err != nil {
		return fmt.Errorf("load current custom AI Provider catalog before save failed: %w", err)
	}
	nextIDs := make(map[string]bool, len(aiProviders))
	for _, aiProvider := range aiProviders {
		nextIDs[aiProvider.AIProviderID] = true
	}
	for _, aiProvider := range current.AIProviders {
		if !nextIDs[aiProvider.AIProviderID] {
			return fmt.Errorf(
				"custom AI Provider %q cannot be removed from the catalog; keep the immutable AIProviderID and change its lifecycle",
				aiProvider.AIProviderID,
			)
		}
	}
	snapshot := &model.AIProviderCatalogSnapshot{
		Version:          model.AIProviderCatalogVersion,
		AIProviders:      cloneCustomAIProviders(aiProviders),
		BuiltinRevisions: cloneBuiltinRevisionMap(current.BuiltinRevisions),
	}
	return s.repo.Save(ctx, snapshot)
}

// MutateCustom serializes the full load-validate-save transaction. Management
// handlers use this instead of a separate Custom + SaveCustom sequence so two
// concurrent operations cannot overwrite each other's catalog changes.
func (s *Service) MutateCustom(ctx context.Context, mutate CustomMutation) ([]model.CustomAIProvider, error) {
	if mutate == nil {
		return nil, fmt.Errorf("custom AI Provider mutation is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	current, err := s.repo.Load(ctx)
	if err != nil {
		return nil, fmt.Errorf("load custom AI Provider catalog before mutation failed: %w", err)
	}
	next, err := mutate(cloneCustomAIProviders(current.AIProviders))
	if err != nil {
		return nil, err
	}
	if err := validateCustomAIProviders(next); err != nil {
		return nil, err
	}
	currentIDs := make(map[string]bool, len(current.AIProviders))
	for _, aiProvider := range current.AIProviders {
		currentIDs[aiProvider.AIProviderID] = true
	}
	nextIDs := make(map[string]bool, len(next))
	for _, aiProvider := range next {
		nextIDs[aiProvider.AIProviderID] = true
	}
	for aiProviderID := range currentIDs {
		if !nextIDs[aiProviderID] {
			return nil, fmt.Errorf(
				"custom AI Provider %q cannot be removed from the catalog; keep the immutable AIProviderID and change its lifecycle",
				aiProviderID,
			)
		}
	}
	snapshot := &model.AIProviderCatalogSnapshot{
		Version:          model.AIProviderCatalogVersion,
		AIProviders:      cloneCustomAIProviders(next),
		BuiltinRevisions: cloneBuiltinRevisionMap(current.BuiltinRevisions),
	}
	if err := s.repo.Save(ctx, snapshot); err != nil {
		return nil, err
	}
	return cloneCustomAIProviders(next), nil
}

func (s *Service) Validate(ctx context.Context) error {
	if err := ValidateBuiltins(); err != nil {
		return fmt.Errorf("validate built-in AI Provider catalog failed: %w", err)
	}
	snapshot, err := s.repo.Load(ctx)
	if err != nil {
		return fmt.Errorf("load custom AI Provider catalog failed: %w", err)
	}
	if err := validateCustomAIProviders(snapshot.AIProviders); err != nil {
		return fmt.Errorf("validate custom AI Provider catalog failed: %w", err)
	}
	if err := validateBuiltinRevisions(snapshot.BuiltinRevisions); err != nil {
		return fmt.Errorf("validate retained built-in AI Provider revisions failed: %w", err)
	}
	return nil
}

func validateBuiltinRevisions(revisionsByAIProvider map[string][]model.AIProviderRuntimeRevision) error {
	for aiProviderID, revisions := range revisionsByAIProvider {
		if _, found := FindBuiltinByID(aiProviderID); !found {
			return fmt.Errorf("retained built-in revisions reference unknown AIProviderID %q", aiProviderID)
		}
		seen := make(map[string]bool, len(revisions))
		for _, revision := range revisions {
			if strings.TrimSpace(revision.Definition.Bin) == "" ||
				strings.TrimSpace(revision.Definition.ACPProgram) == "" {
				return fmt.Errorf(
					"retained built-in AIProviderID %q revision %q has an incomplete runtime definition",
					aiProviderID,
					revision.Revision,
				)
			}
			expected := RevisionForDefinition(revision.Definition)
			if revision.Revision != expected {
				return fmt.Errorf(
					"retained built-in AIProviderID %q revision %q is not content-addressed; expected %q",
					aiProviderID,
					revision.Revision,
					expected,
				)
			}
			if seen[revision.Revision] {
				return fmt.Errorf(
					"retained built-in AIProviderID %q has duplicate revision %q",
					aiProviderID,
					revision.Revision,
				)
			}
			seen[revision.Revision] = true
		}
	}
	return nil
}

func (s *Service) reconcileBuiltinRevisions(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	snapshot, err := s.repo.Load(ctx)
	if err != nil {
		return err
	}
	if snapshot.BuiltinRevisions == nil {
		snapshot.BuiltinRevisions = make(map[string][]model.AIProviderRuntimeRevision)
	}
	changed := false
	builtins := BuiltinSnapshot()
	builtinIDs := make(map[string]bool, len(builtins))
	for _, builtin := range builtins {
		builtinIDs[builtin.AIProviderID] = true
	}
	for aiProviderID := range snapshot.BuiltinRevisions {
		if builtinIDs[aiProviderID] {
			continue
		}
		logger.Warnf(ctx, "[AI Provider.catalog] prune retained revisions for removed built-in AIProviderID %q", aiProviderID)
		delete(snapshot.BuiltinRevisions, aiProviderID)
		changed = true
	}
	for _, builtin := range builtins {
		if builtin.Deprecated {
			continue
		}
		candidate := model.AIProviderRuntimeRevision{
			Revision:   RevisionForDefinition(builtin.RuntimeDefinition()),
			Definition: builtin.RuntimeDefinition(),
		}
		known := make(map[string]bool, len(snapshot.BuiltinRevisions[builtin.AIProviderID]))
		for _, retained := range snapshot.BuiltinRevisions[builtin.AIProviderID] {
			known[retained.Revision] = true
		}
		if !known[candidate.Revision] {
			snapshot.BuiltinRevisions[builtin.AIProviderID] = append(
				snapshot.BuiltinRevisions[builtin.AIProviderID],
				candidate,
			)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return s.repo.Save(ctx, snapshot)
}

func (s *Service) retainBuiltinBinding(
	ctx context.Context,
	binding model.AIProviderRuntimeBinding,
) error {
	if _, found := FindBuiltinByID(binding.AIProviderID); !found {
		return fmt.Errorf("AIProviderID %q is not built-in", binding.AIProviderID)
	}
	if binding.Revision != RevisionForDefinition(binding.Definition) {
		return fmt.Errorf(
			"runtime revision %q is not content-addressed for AIProviderID %q",
			binding.Revision,
			binding.AIProviderID,
		)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snapshot, err := s.repo.Load(ctx)
	if err != nil {
		return err
	}
	for _, retained := range snapshot.BuiltinRevisions[binding.AIProviderID] {
		if retained.Revision == binding.Revision {
			return nil
		}
	}
	snapshot.BuiltinRevisions[binding.AIProviderID] = append(
		snapshot.BuiltinRevisions[binding.AIProviderID],
		model.AIProviderRuntimeRevision{
			Revision:   binding.Revision,
			Definition: binding.Definition,
		},
	)
	return s.repo.Save(ctx, snapshot)
}

func validateCustomAIProviders(aiProviders []model.CustomAIProvider) error {
	builtins := BuiltinSnapshot()
	builtinIDs := make(map[string]bool, len(builtins))
	definitionOwners := make(map[string]string, len(builtins)+len(aiProviders))
	for _, builtin := range builtins {
		builtinIDs[builtin.AIProviderID] = true
		definitionOwners[runtimeDefinitionKey(builtin.RuntimeDefinition())] = builtin.AIProviderID
		for _, historical := range builtin.HistoricalIdentifiers {
			if historical.Kind != IdentifierKindACPCommand {
				continue
			}
			definition, err := LegacyDefinition(historical.Value)
			if err != nil {
				return err
			}
			definition.Bin = builtin.Bin
			key := runtimeDefinitionKey(definition)
			if owner, exists := definitionOwners[key]; exists && owner != builtin.AIProviderID {
				return fmt.Errorf(
					"built-in AI Provider historical runtime definition %q conflicts with AI Provider %q",
					historical.Value,
					owner,
				)
			}
			definitionOwners[key] = builtin.AIProviderID
		}
	}

	aiProviderIDs := make(map[string]bool, len(aiProviders))
	for aiProviderIndex, aiProvider := range aiProviders {
		if strings.TrimSpace(aiProvider.AIProviderID) == "" {
			return fmt.Errorf("custom AI Provider at index %d has an empty AIProviderID", aiProviderIndex)
		}
		if builtinIDs[aiProvider.AIProviderID] {
			return fmt.Errorf("custom AIProviderID %q conflicts with a built-in AI Provider", aiProvider.AIProviderID)
		}
		if aiProviderIDs[aiProvider.AIProviderID] {
			return fmt.Errorf("duplicate custom AIProviderID %q", aiProvider.AIProviderID)
		}
		aiProviderIDs[aiProvider.AIProviderID] = true
		if strings.TrimSpace(aiProvider.DisplayName) == "" {
			return fmt.Errorf("custom AI Provider %q has an empty DisplayName", aiProvider.AIProviderID)
		}
		switch aiProvider.Lifecycle {
		case model.AIProviderLifecycleActive, model.AIProviderLifecycleDeleting, model.AIProviderLifecycleDeleted:
		default:
			return fmt.Errorf("custom AI Provider %q has invalid lifecycle %q", aiProvider.AIProviderID, aiProvider.Lifecycle)
		}
		if strings.TrimSpace(aiProvider.CurrentRevision) == "" {
			return fmt.Errorf("custom AI Provider %q has an empty current revision", aiProvider.AIProviderID)
		}

		revisions := make(map[string]bool, len(aiProvider.Revisions))
		hasCurrent := false
		for revisionIndex, revision := range aiProvider.Revisions {
			if strings.TrimSpace(revision.Revision) == "" {
				return fmt.Errorf(
					"custom AI Provider %q revision at index %d has an empty revision ID",
					aiProvider.AIProviderID,
					revisionIndex,
				)
			}
			if revisions[revision.Revision] {
				return fmt.Errorf("custom AI Provider %q has duplicate revision %q", aiProvider.AIProviderID, revision.Revision)
			}
			revisions[revision.Revision] = true
			expectedRevision := RevisionForDefinition(revision.Definition)
			if revision.Revision != expectedRevision {
				return fmt.Errorf(
					"custom AI Provider %q revision %q is not content-addressed; expected %q",
					aiProvider.AIProviderID,
					revision.Revision,
					expectedRevision,
				)
			}
			if revision.Revision == aiProvider.CurrentRevision {
				hasCurrent = true
			}
			if strings.TrimSpace(revision.Definition.Bin) == "" ||
				strings.TrimSpace(revision.Definition.ACPProgram) == "" {
				return fmt.Errorf(
					"custom AI Provider %q revision %q has an incomplete runtime definition: Bin and ACPProgram are required",
					aiProvider.AIProviderID,
					revision.Revision,
				)
			}
		}
		if !hasCurrent {
			return fmt.Errorf(
				"custom AI Provider %q current revision %q is missing from revisions",
				aiProvider.AIProviderID,
				aiProvider.CurrentRevision,
			)
		}

		currentDefinition := currentRuntimeDefinition(aiProvider)
		key := runtimeDefinitionKey(currentDefinition)
		if owner, exists := definitionOwners[key]; exists && owner != aiProvider.AIProviderID {
			return fmt.Errorf(
				"custom AI Provider %q current runtime revision %q conflicts with AI Provider %q",
				aiProvider.AIProviderID,
				aiProvider.CurrentRevision,
				owner,
			)
		}
		// Only current custom definitions are unique directory identities.
		// Historical definitions may coexist across AIProviderIDs while retained by
		// sessions or resumable runs; their runtime keys remain AIProviderID-scoped.
		definitionOwners[key] = aiProvider.AIProviderID
	}
	return nil
}

func (s *Service) PruneUnreferencedCustomRevisions(
	ctx context.Context,
	referenced map[string]map[string]bool,
) ([]model.AIProviderRuntimeBinding, error) {
	var removed []model.AIProviderRuntimeBinding
	_, err := s.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		for aiProviderIndex := range aiProviders {
			aiProvider := &aiProviders[aiProviderIndex]
			kept := make([]model.AIProviderRuntimeRevision, 0, len(aiProvider.Revisions))
			for _, revision := range aiProvider.Revisions {
				if revision.Revision == aiProvider.CurrentRevision ||
					referenced[aiProvider.AIProviderID][revision.Revision] {
					kept = append(kept, revision)
					continue
				}
				removed = append(removed, model.AIProviderRuntimeBinding{
					AIProviderID: aiProvider.AIProviderID,
					Revision:     revision.Revision,
					RuntimeKey:   RuntimeKey(aiProvider.AIProviderID, revision.Revision),
					Definition:   revision.Definition,
				})
			}
			aiProvider.Revisions = kept
		}
		return aiProviders, nil
	})
	if err != nil {
		return nil, err
	}
	return removed, nil
}

func (s *Service) PruneUnreferencedBuiltinRevisions(
	ctx context.Context,
	referenced map[string]map[string]bool,
) ([]model.AIProviderRuntimeBinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	snapshot, err := s.repo.Load(ctx)
	if err != nil {
		return nil, err
	}
	var removed []model.AIProviderRuntimeBinding
	changed := false
	for _, builtin := range BuiltinSnapshot() {
		current := ""
		if !builtin.Deprecated {
			current = BindingForBuiltin(builtin).Revision
		}
		revisions := snapshot.BuiltinRevisions[builtin.AIProviderID]
		kept := make([]model.AIProviderRuntimeRevision, 0, len(revisions))
		for _, revision := range revisions {
			if (current != "" && revision.Revision == current) ||
				referenced[builtin.AIProviderID][revision.Revision] {
				kept = append(kept, revision)
				continue
			}
			removed = append(removed, model.AIProviderRuntimeBinding{
				AIProviderID: builtin.AIProviderID,
				Revision:     revision.Revision,
				RuntimeKey:   RuntimeKey(builtin.AIProviderID, revision.Revision),
				Definition:   revision.Definition,
			})
			changed = true
		}
		snapshot.BuiltinRevisions[builtin.AIProviderID] = kept
	}
	if !changed {
		return nil, nil
	}
	if err := s.repo.Save(ctx, snapshot); err != nil {
		return nil, err
	}
	return removed, nil
}

func currentRuntimeDefinition(aiProvider model.CustomAIProvider) model.AIProviderRuntimeDefinition {
	for _, revision := range aiProvider.Revisions {
		if revision.Revision == aiProvider.CurrentRevision {
			return cloneRuntimeDefinition(revision.Definition)
		}
	}
	return cloneRuntimeDefinition(model.AIProviderRuntimeDefinition{})
}

func cloneRuntimeDefinition(definition model.AIProviderRuntimeDefinition) model.AIProviderRuntimeDefinition {
	definition.ACPArgs = append([]string{}, definition.ACPArgs...)
	return definition
}

func runtimeDefinitionKey(definition model.AIProviderRuntimeDefinition) string {
	if len(definition.ACPArgs) == 0 {
		definition.ACPArgs = nil
	}
	var builder strings.Builder
	appendKeyPart := func(value string) {
		fmt.Fprintf(&builder, "%d:%s", len(value), value)
	}
	appendKeyPart(definition.Bin)
	appendKeyPart(definition.ACPProgram)
	for _, arg := range definition.ACPArgs {
		appendKeyPart(arg)
	}
	return builder.String()
}

func DefinitionEqual(a, b model.AIProviderRuntimeDefinition) bool {
	return runtimeDefinitionKey(a) == runtimeDefinitionKey(b)
}

func DefinitionReservationKey(definition model.AIProviderRuntimeDefinition) string {
	return runtimeDefinitionKey(definition)
}

func cloneCustomAIProviders(aiProviders []model.CustomAIProvider) []model.CustomAIProvider {
	if aiProviders == nil {
		return []model.CustomAIProvider{}
	}
	result := make([]model.CustomAIProvider, len(aiProviders))
	for aiProviderIndex, aiProvider := range aiProviders {
		result[aiProviderIndex] = aiProvider
		result[aiProviderIndex].Revisions = make([]model.AIProviderRuntimeRevision, len(aiProvider.Revisions))
		for revisionIndex, revision := range aiProvider.Revisions {
			result[aiProviderIndex].Revisions[revisionIndex] = revision
			result[aiProviderIndex].Revisions[revisionIndex].Definition =
				cloneRuntimeDefinition(revision.Definition)
		}
	}
	return result
}

func cloneRuntimeRevisions(revisions []model.AIProviderRuntimeRevision) []model.AIProviderRuntimeRevision {
	if revisions == nil {
		return nil
	}
	result := make([]model.AIProviderRuntimeRevision, len(revisions))
	for index, revision := range revisions {
		result[index] = revision
		result[index].Definition = cloneRuntimeDefinition(revision.Definition)
	}
	return result
}

func cloneBuiltinRevisionMap(
	in map[string][]model.AIProviderRuntimeRevision,
) map[string][]model.AIProviderRuntimeRevision {
	if in == nil {
		return nil
	}
	out := make(map[string][]model.AIProviderRuntimeRevision, len(in))
	for aiProviderID, revisions := range in {
		out[aiProviderID] = cloneRuntimeRevisions(revisions)
	}
	return out
}
