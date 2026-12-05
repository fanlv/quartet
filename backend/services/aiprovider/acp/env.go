package acp

import (
	pkgacp "github.com/fanlv/quartet/backend/pkg/acp"
	"github.com/fanlv/quartet/backend/services/aiprovider/runtimeenv"
)

// InitEnvProvider supplies the same effective AI Provider settings used by login,
// installation and usage requests. Call it before starting or probing AI Providers.
func InitEnvProvider(readEnvironment func(string) map[string]string) {
	pkgacp.SetEnvProvider(func(aiProviderID string) []pkgacp.EnvVar {
		effective := (runtimeenv.Resolver{}).Effective(aiProviderID, readEnvironment(aiProviderID))
		out := make([]pkgacp.EnvVar, 0, len(effective))
		for key, value := range effective {
			out = append(out, pkgacp.EnvVar{Key: key, Value: value})
		}
		return out
	})
}
