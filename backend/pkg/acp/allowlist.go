package acp

import (
	"fmt"
	"strings"
	"sync"
)

type RuntimeDefinition struct {
	Program     string
	Args        []string
	EnvKey      string
	Env         []EnvVar
	OverrideEnv bool
}

// allowedAIProviderCommands is the set of allowed ACP AI Provider runtime keys.
// Populated at startup via RegisterAIProviderRuntime.
var (
	allowedAIProviderCommands   = make(map[string]bool)
	allowedAIProviderRuntimes   = make(map[string]RuntimeDefinition)
	allowedAIProviderCommandsMu sync.RWMutex
)

func RegisterAIProviderRuntime(key string, definition RuntimeDefinition) error {
	key = strings.TrimSpace(key)
	definition.Program = strings.TrimSpace(definition.Program)
	if key == "" || definition.Program == "" {
		return fmt.Errorf("register ACP runtime failed: key and program are required")
	}
	allowedAIProviderCommandsMu.Lock()
	allowedAIProviderRuntimes[key] = RuntimeDefinition{
		Program:     definition.Program,
		Args:        append([]string(nil), definition.Args...),
		EnvKey:      definition.EnvKey,
		Env:         append([]EnvVar(nil), definition.Env...),
		OverrideEnv: definition.OverrideEnv,
	}
	allowedAIProviderCommands[key] = true
	allowedAIProviderCommandsMu.Unlock()
	return nil
}

func UnregisterAIProviderRuntime(key string) {
	allowedAIProviderCommandsMu.Lock()
	delete(allowedAIProviderRuntimes, key)
	delete(allowedAIProviderCommands, key)
	allowedAIProviderCommandsMu.Unlock()
}

func AIProviderRuntime(key string) (RuntimeDefinition, bool) {
	allowedAIProviderCommandsMu.RLock()
	defer allowedAIProviderCommandsMu.RUnlock()
	definition, ok := allowedAIProviderRuntimes[key]
	if !ok {
		return RuntimeDefinition{}, false
	}
	definition.Args = append([]string(nil), definition.Args...)
	definition.Env = append([]EnvVar(nil), definition.Env...)
	return definition, true
}

// IsAllowedAIProviderCommand checks whether the given aiProviderType is in the whitelist.
func IsAllowedAIProviderCommand(aiProviderType string) bool {
	allowedAIProviderCommandsMu.RLock()
	defer allowedAIProviderCommandsMu.RUnlock()
	return allowedAIProviderCommands[aiProviderType]
}

// AllowedAIProviderCommands returns a snapshot of the current allowed command list.
func AllowedAIProviderCommands() []string {
	allowedAIProviderCommandsMu.RLock()
	defer allowedAIProviderCommandsMu.RUnlock()
	cmds := make([]string, 0, len(allowedAIProviderCommands))
	for cmd := range allowedAIProviderCommands {
		cmds = append(cmds, cmd)
	}
	return cmds
}

// orphanCleanupKeywords returns distinctive tokens from registered runtime
// programs/args and compatibility commands so the orphan-cleanup scanner can
// match against /proc/<pid>/cmdline even when execution is allowed only through
// a stable runtime key.
func orphanCleanupKeywords() map[string]bool {
	// genericTokens are argv tokens that are too common across ACP AI Providers or
	// unrelated system processes to safely identify a Quartet-owned subprocess.
	// They are excluded from orphan-cleanup keywords, which are later matched
	// against /proc/<pid>/cmdline.
	genericTokens := map[string]bool{
		"npx": true, "npm": true, "exec": true, "node": true,
		"acp": true, "serve": true,
		"-y": true, "--acp": true, "--stdio": true, "--output-format": true,
	}

	allowedAIProviderCommandsMu.RLock()
	defer allowedAIProviderCommandsMu.RUnlock()

	keywords := make(map[string]bool)
	addTokens := func(values ...string) {
		for _, value := range values {
			for _, token := range strings.Fields(value) {
				if !genericTokens[token] {
					keywords[token] = true
				}
			}
		}
	}
	for cmd := range allowedAIProviderCommands {
		addTokens(cmd)
	}
	for _, runtimeDefinition := range allowedAIProviderRuntimes {
		addTokens(runtimeDefinition.Program)
		for _, arg := range runtimeDefinition.Args {
			addTokens(arg)
		}
	}
	return keywords
}
