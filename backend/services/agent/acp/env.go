package acp

import (
	pkgacp "github.com/fanlv/quartet/backend/pkg/acp"
	"github.com/fanlv/quartet/backend/services/agent/runtimeenv"
)

// InitEnvProvider supplies the same effective Agent settings used by login,
// installation and usage requests. Call it before starting or probing Agents.
func InitEnvProvider(readEnvironment func(string) map[string]string) {
	pkgacp.SetEnvProvider(func(agentID string) []pkgacp.EnvVar {
		effective := (runtimeenv.Resolver{}).Effective(agentID, readEnvironment(agentID))
		out := make([]pkgacp.EnvVar, 0, len(effective))
		for key, value := range effective {
			out = append(out, pkgacp.EnvVar{Key: key, Value: value})
		}
		return out
	})
}
