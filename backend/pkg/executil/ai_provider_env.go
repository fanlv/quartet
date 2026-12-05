package executil

import (
	"os/exec"
	"slices"
	"strings"
)

// AIProviderEnv filters proxy variables from the inherited environment before applying AI Provider settings.
func AIProviderEnv(cmd *exec.Cmd, configured map[string]string) []string {
	env := slices.DeleteFunc(cmd.Environ(), func(entry string) bool {
		key, _, _ := strings.Cut(entry, "=")
		switch strings.ToLower(key) {
		case "http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy",
			"npm_config_proxy", "npm_config_http_proxy", "npm_config_https_proxy",
			"npm_config_all_proxy", "npm_config_no_proxy", "npm_config_noproxy":
			return true
		}
		return false
	})
	for key, value := range configured {
		env = append(env, key+"="+value)
	}
	return env
}
