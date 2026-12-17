package consts

import (
	"os"
	"strings"
)

const (
	KeyGroupChatPrompt = "group_chat_prompt"
)

// Default values
const (
	DefaultSessionTitle    = "New Chat"
	DefaultJobTitle        = "New Job"
	ScheduleJobTitlePrefix = "⏰ "
)

// Default agent. Exactly one agent with this fixed ID is guaranteed
// to exist per installation: it is auto-created on first boot with workdir
// defaulting to $HOME, and the delete handler refuses requests for it so the
// system always has a fallback target (e.g. scheduled tasks with no explicit
// agent, or new users who haven't created one yet).
const ()

// Environment variable keys
const (
	EnvKeyTimeZone                = "TZ"                          // process local time zone used when timer time zones are omitted
	EnvKeyCLISessionFile          = "SOPHIA_CLI_SESSION_FILE"     // override the client credential store path
	EnvKeyListenAddr              = "SOPHIA_LISTEN_ADDR"          // override the default HTTP or HTTPS listen address
	EnvKeyLogHTTPBody             = "SOPHIA_LOG_HTTP_BODY"        // opt-in to log request/response bodies (noisy, may leak secrets; disabled by default)
	EnvKeyLogLevel                = "SOPHIA_LOG_LEVEL"            // initial log level: debug|info|warn|error (default info)
	EnvKeyCORSOrigins             = "SOPHIA_CORS_ORIGINS"         // comma-separated CORS allowlist; defaults to same-origin if unset
	EnvKeyTrustedProxies          = "SOPHIA_TRUSTED_PROXIES"      // comma-separated trusted reverse-proxy IPs/CIDRs; defaults to loopback only
	EnvKeyStaticDir               = "SOPHIA_STATIC_DIR"           // dir served as the web UI static root; default "static" (relative to cwd)
	EnvKeyMaxACPAIProviders       = "SOPHIA_MAX_ACP_AI_PROVIDERS" // maximum number of cached ACP provider instances
	EnvKeyCertsDir                = "SOPHIA_CERTS_DIR"            // dir holding cert.pem/key.pem; defaults to LOCAL_MEMORY/apps/fanlv.fun
	EnvKeyEnableHTTPS             = "SOPHIA_ENABLE_HTTPS"         // truthy (1/true/yes) enables HTTPS when TLS certificates are available
	EnvKeyCodexPath               = "CODEX_PATH"                  // Codex executable selected by the adapter and one-shot CLI
	EnvKeyCodexHome               = "CODEX_HOME"                  // Codex credential, configuration and session directory
	EnvKeyCodexAPIKey             = "CODEX_API_KEY"               // Codex API-key override
	EnvKeyOpenAIIdentityTokenFile = "OPENAI_IDENTITY_TOKEN_FILE"  // Workload identity token used instead of a stored Codex login
	EnvKeyOpenAIAuthProvider      = "OPENAI_AUTH_PROVIDER"        // Workload identity authentication provider
	EnvKeyClaudeCodeExecutable    = "CLAUDE_CODE_EXECUTABLE"      // Claude Code executable selected by claude-agent-acp
	EnvKeyNoBrowser               = "NO_BROWSER"                  // disable automatic browser login in ACP probes and web authentication
	EnvKeyBrowser                 = "BROWSER"                     // browser command used by AI Providers; probes replace it with a no-op
	EnvKeyGeminiAPIKey            = "GEMINI_API_KEY"              // Gemini API-key authentication
	EnvKeyGeminiCLIHome           = "GEMINI_CLI_HOME"             // Gemini/Antigravity CLI configuration and credential root (default ~/.gemini)
	EnvKeyOpenAIAPIKey            = "OPENAI_API_KEY"              // OpenAI API-key authentication
)

// Builtin variable keys shared with the graph workflow engine.
const (
	// VarCurrentTime is injected per loop iteration by graph loopvars.
	VarCurrentTime = "_current_time"
)

const (
	EnvPrefix       = "SOPHIA_"
	LegacyEnvPrefix = "QUARTET_"
)

// LookupEnv reads the Sophia spelling first and accepts legacy deployment settings.
func LookupEnv(key string) (string, bool) {
	if value, ok := os.LookupEnv(key); ok {
		return value, true
	}
	if suffix, ok := strings.CutPrefix(key, EnvPrefix); ok {
		return os.LookupEnv(LegacyEnvPrefix + suffix)
	}
	return "", false
}

func GetEnv(key string) string {
	value, _ := LookupEnv(key)
	return value
}
