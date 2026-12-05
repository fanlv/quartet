package catalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fanlv/quartet/backend/types/model"
)

func RevisionForDefinition(definition model.AIProviderRuntimeDefinition) string {
	if len(definition.ACPArgs) == 0 {
		definition.ACPArgs = nil
	}
	data, _ := json.Marshal(definition)
	sum := sha256.Sum256(data)
	return "rev-" + hex.EncodeToString(sum[:12])
}

func RuntimeKey(aiProviderID, revision string) string {
	return aiProviderID + "@" + revision
}

func BindingForBuiltin(aiProvider BuiltinAIProvider) model.AIProviderRuntimeBinding {
	definition := aiProvider.RuntimeDefinition()
	revision := RevisionForDefinition(definition)
	return model.AIProviderRuntimeBinding{
		AIProviderID: aiProvider.AIProviderID,
		Revision:     revision,
		RuntimeKey:   RuntimeKey(aiProvider.AIProviderID, revision),
		Definition:   definition,
	}
}

func LegacyBindingForBuiltin(aiProvider BuiltinAIProvider, identifier string) (model.AIProviderRuntimeBinding, error) {
	if identifier == aiProvider.Command || identifier == aiProvider.AIProviderID ||
		identifier == aiProvider.Bin || identifier == aiProvider.EnvKey {
		return BindingForBuiltin(aiProvider), nil
	}
	for _, historical := range aiProvider.HistoricalIdentifiers {
		if historical.Value != identifier {
			continue
		}
		if historical.Kind != IdentifierKindACPCommand {
			return BindingForBuiltin(aiProvider), nil
		}
		definition, err := LegacyDefinition(identifier)
		if err != nil {
			return model.AIProviderRuntimeBinding{}, err
		}
		definition.Bin = aiProvider.Bin
		revision := RevisionForDefinition(definition)
		return model.AIProviderRuntimeBinding{
			AIProviderID: aiProvider.AIProviderID,
			Revision:     revision,
			RuntimeKey:   RuntimeKey(aiProvider.AIProviderID, revision),
			Definition:   definition,
		}, nil
	}
	return model.AIProviderRuntimeBinding{}, fmt.Errorf(
		"identifier %q is not declared by built-in AIProviderID %q",
		identifier,
		aiProvider.AIProviderID,
	)
}

func BindingForCustom(aiProvider model.CustomAIProvider, revisionID string) (model.AIProviderRuntimeBinding, error) {
	if revisionID == "" {
		revisionID = aiProvider.CurrentRevision
	}
	for _, revision := range aiProvider.Revisions {
		if revision.Revision != revisionID {
			continue
		}
		return model.AIProviderRuntimeBinding{
			AIProviderID: aiProvider.AIProviderID,
			Revision:     revision.Revision,
			RuntimeKey:   RuntimeKey(aiProvider.AIProviderID, revision.Revision),
			Definition:   revision.Definition,
		}, nil
	}
	return model.AIProviderRuntimeBinding{}, fmt.Errorf(
		"AIProviderID %q does not contain runtime revision %q",
		aiProvider.AIProviderID,
		revisionID,
	)
}

// LegacyDefinition is only used while migrating command-string sessions. New
// records always persist a structured definition and never pass through this
// parser.
func LegacyDefinition(command string) (model.AIProviderRuntimeDefinition, error) {
	parts := strings.Fields(command)
	if len(parts) == 0 {
		return model.AIProviderRuntimeDefinition{}, fmt.Errorf("legacy ACP command is empty")
	}
	return model.AIProviderRuntimeDefinition{
		Bin:        parts[0],
		ACPProgram: parts[0],
		ACPArgs:    append([]string{}, parts[1:]...),
	}, nil
}
