package path

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fanlv/sophia/backend/types/consts"
)

const (
	localMemoryEnvVar = "LOCAL_MEMORY"

	sophiaDir       = "sophia"
	legacySophiaDir = "quartet"
	sophiaConfigDir = "config"
	sophiaDataDir   = "data"
	varDir          = "var"
	stateDir        = "state"
	cacheDir        = "cache"
	tmpDir          = "tmp"
	metaDir         = ".meta"
	jobsDir         = "jobs"
	sessionsDir     = "sessions"

	graphWorkflowsDir = "graph-workflows"
	graphRunDir       = "graph_run"

	// metaFile is the filename for session metadata
	metaFile = "meta.json"

	// messagesFile is the filename for chat messages
	messagesFile = "messages.jsonl"

	// settingsFile is the filename for general settings
	settingsFile = "settings.json"

	// aiProviderCatalogFile stores custom AI providers. Built-in
	// entries remain code-owned and are merged by the catalog service.
	aiProviderCatalogFile = "ai-providers.json"

	// recentDirsFile is the filename for recent directory history
	recentDirsFile = "recent-dirs.json"

	// acpProbeCacheFile stores the last successfully refreshed ACP selector
	// snapshot so the Home AI Provider list does not wait for subprocess cold starts.
	acpProbeCacheFile = "acp-probe.json"

	// jobMetaFile is the filename for job metadata
	jobMetaFile = "job.json"

	graphRunFile          = "run.json"
	graphRunInstancesFile = "instances.json"
	graphRunEdgesFile     = "edges.json"
	graphRunVariablesFile = "variables.json"
	graphRunLineageFile   = "session_lineage.json"
	graphRunProgressFile  = "progress.json"
	graphRunResumeFile    = "resume.json"
	graphRunEventsFile    = "events.jsonl"
)

// MetaDir returns {sessionDir}/.meta/.
func MetaDir(sessionDir string) string {
	return filepath.Join(sessionDir, metaDir)
}

// MetaFilePath returns the meta.json file path within a session directory
func MetaFilePath(sessionDir string) string {
	return filepath.Join(sessionDir, metaDir, metaFile)
}

// MessagesFilePath returns the messages.jsonl file path within a session directory
func MessagesFilePath(sessionDir string) string {
	return filepath.Join(sessionDir, metaDir, messagesFile)
}

// LocalMemoryDir returns {LOCAL_MEMORY}/, the stable Memory root configured by
// the LOCAL_MEMORY env var.
func LocalMemoryDir() (string, error) {
	root := strings.TrimSpace(os.Getenv(localMemoryEnvVar))
	if root == "" {
		return "", fmt.Errorf("%s env var is not set", localMemoryEnvVar)
	}
	if !filepath.IsAbs(root) {
		return "", fmt.Errorf("%s must be an absolute path, got %q", localMemoryEnvVar, root)
	}
	return filepath.Clean(root), nil
}

// WebCertsDir returns the directory containing the Web server's certificate and key.
func WebCertsDir() (string, error) {
	if dir := strings.TrimSpace(consts.GetEnv(consts.EnvKeyCertsDir)); dir != "" {
		return filepath.Abs(dir)
	}
	root, err := LocalMemoryDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "apps", "fanlv.fun"), nil
}

// existingOrNewSophiaDir keeps existing installations on their original data
// or runtime directory. A fresh installation starts with the Sophia name.
func existingOrNewSophiaDir(parent string) (string, error) {
	legacy := filepath.Join(parent, legacySophiaDir)
	if _, err := os.Lstat(legacy); err == nil {
		return legacy, nil
	} else if !os.IsNotExist(err) {
		return "", fmt.Errorf("check existing Sophia directory %s: %w", legacy, err)
	}
	return filepath.Join(parent, sophiaDir), nil
}

// SophiaDir returns the root of Sophia configuration and persistent data.
func SophiaDir() (string, error) {
	root, err := LocalMemoryDir()
	if err != nil {
		return "", err
	}
	return existingOrNewSophiaDir(root)
}

// SophiaConfigDir returns {LOCAL_MEMORY}/sophia/config/, the root of
// human-maintained Sophia configuration.
func SophiaConfigDir() (string, error) {
	dir, err := SophiaDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, sophiaConfigDir), nil
}

// SophiaDataDir returns {LOCAL_MEMORY}/sophia/data/, the root of persistent
// Sophia business data.
func SophiaDataDir() (string, error) {
	dir, err := SophiaDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, sophiaDataDir), nil
}

// CodexAccountsFile stores private Codex profiles and interrupted file swaps
// under human-owned configuration so the Memory repository can carry them to
// other machines.
func CodexAccountsFile() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "codex-accounts", "accounts.json"), nil
}

func CodexLoginTmpDir() (string, error) {
	dir, err := SophiaTmpDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "codex-login"), nil
}

// CodexHome resolves the same user-level home used by Codex and its adapter.
func CodexHome(environment map[string]string) (string, error) {
	home, configured := environment[consts.EnvKeyCodexHome]
	if !configured {
		home = os.Getenv(consts.EnvKeyCodexHome)
	}
	if strings.TrimSpace(home) == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("resolve Codex home: %w", err)
		}
		home = filepath.Join(userHome, ".codex")
	}
	if !filepath.IsAbs(home) {
		return "", fmt.Errorf("%s must be an absolute path: %s", consts.EnvKeyCodexHome, home)
	}
	return filepath.Clean(home), nil
}

// SophiaRuntimeDir returns {LOCAL_MEMORY}/var/sophia/, the root of Sophia
// runtime state, cache and temp files.
func SophiaRuntimeDir() (string, error) {
	root, err := LocalMemoryDir()
	if err != nil {
		return "", err
	}
	return existingOrNewSophiaDir(filepath.Join(root, varDir))
}

// SophiaStateDir returns {LOCAL_MEMORY}/var/sophia/state/.
func SophiaStateDir() (string, error) {
	dir, err := SophiaRuntimeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, stateDir), nil
}

func AgentConfigDir() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "agents"), nil
}

func AgentStateDir() (string, error) {
	dir, err := SophiaStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "agents"), nil
}

func SophiaSecretsDir() (string, error) {
	dir, err := SophiaRuntimeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "secrets"), nil
}

func TaskPushStateDir() (string, error) {
	dir, err := SophiaStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "apns"), nil
}

func PushMessagesDir() (string, error) {
	dir, err := TaskPushStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "messages"), nil
}

func TaskPushConfigFile() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "apns.json"), nil
}

// SophiaCacheDir returns {LOCAL_MEMORY}/var/sophia/cache/.
func SophiaCacheDir() (string, error) {
	dir, err := SophiaRuntimeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, cacheDir), nil
}

func StorageInventoryCacheFile() (string, error) {
	dir, err := SophiaCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "storage-inventory.json"), nil
}

// SophiaTmpDir returns {LOCAL_MEMORY}/var/sophia/tmp/.
func SophiaTmpDir() (string, error) {
	dir, err := SophiaRuntimeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, tmpDir), nil
}

// AuthConfigDir returns the persistent authentication configuration root.
func AuthConfigDir() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "auth"), nil
}

func AuthSystemFile() (string, error) {
	dir, err := AuthConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "system.json"), nil
}

func AuthUsersDir() (string, error) {
	dir, err := AuthConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "users"), nil
}

func AuthRolesDir() (string, error) {
	dir, err := AuthConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "roles"), nil
}

func AuthSessionsDir() (string, error) {
	dir, err := SophiaStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "auth", "sessions"), nil
}

// IconCacheDir returns {LOCAL_MEMORY}/var/sophia/cache/icons/.
func IconCacheDir() (string, error) {
	dir, err := SophiaCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "icons"), nil
}

// SettingsConfigFile returns the persistent settings.json path.
func SettingsConfigFile() (string, error) {
	dir, err := SophiaDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, settingsFile), nil
}

// AIProviderCatalogFile returns the persistent custom AI provider catalog path.
func AIProviderCatalogFile() (string, error) {
	dir, err := SophiaDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, aiProviderCatalogFile), nil
}

// RecentDirsFile returns the runtime recent-directory state file.
func RecentDirsFile() (string, error) {
	dir, err := SophiaStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, recentDirsFile), nil
}

// ACPProbeCacheFile returns the persisted ACP selector snapshot path.
func ACPProbeCacheFile() (string, error) {
	dir, err := SophiaCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, acpProbeCacheFile), nil
}

// FileSharesFile returns {LOCAL_MEMORY}/sophia/data/file-shares.json.
func FileSharesFile() (string, error) {
	dir, err := SophiaDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "file-shares.json"), nil
}

// PromptsDir returns {LOCAL_MEMORY}/sophia/config/prompts/, the
// human-maintained prompt directory.
func PromptsDir() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "prompts"), nil
}

// GraphWorkflowsDir returns {LOCAL_MEMORY}/sophia/config/graph-workflows/.
// Holds one JSON file per GraphWorkflow config (the editable/saved workflow
// definitions). GraphRun runtime artifacts (snapshots, instance/edge state)
// live elsewhere and are owned by the execution engine, not here.
func GraphWorkflowsDir() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, graphWorkflowsDir), nil
}

// MessagePresetsDir returns the persistent preset-message configuration root.
func MessagePresetsDir() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "message-presets"), nil
}

func GlobalMessagePresetsFile() (string, error) {
	dir, err := MessagePresetsDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "global.json"), nil
}

func AgentMessagePresetsDir() (string, error) {
	dir, err := MessagePresetsDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "agents"), nil
}

func AgentMessagePresetsFile(agentID string) (string, error) {
	dir, err := AgentMessagePresetsDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, agentID+".json"), nil
}

// GraphRunDir returns the runtime artifact directory for a GraphRun bound to a
// Job: {LOCAL_MEMORY}/sophia/data/jobs/{jobID}/graph_run/.
// The run data lives with the Job, not in the global AI Provider directory.
func GraphRunDir(jobID string) string {
	return filepath.Join(LocalJobDir(jobID), graphRunDir)
}

// GraphRunFile returns the persisted GraphRun metadata and baseline snapshot.
func GraphRunFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunFile)
}

// GraphRunInstancesFile returns the instance-state snapshot file for a run.
func GraphRunInstancesFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunInstancesFile)
}

// GraphRunEdgesFile returns the edge-state snapshot file for a run.
func GraphRunEdgesFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunEdgesFile)
}

// GraphRunVariablesFile returns the visible-variable snapshot file for a run.
func GraphRunVariablesFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunVariablesFile)
}

// GraphRunSessionLineageFile returns the session-lineage snapshot file for a run.
func GraphRunSessionLineageFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunLineageFile)
}

// GraphRunProgressFile returns the progress snapshot file for a run.
func GraphRunProgressFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunProgressFile)
}

// GraphRunResumeFile returns the resume snapshot file for a run.
func GraphRunResumeFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunResumeFile)
}

// GraphRunEventsFile returns the append-only event log file for a run.
func GraphRunEventsFile(jobID string) string {
	return filepath.Join(GraphRunDir(jobID), graphRunEventsFile)
}

// ShellTempDir returns {LOCAL_MEMORY}/var/sophia/tmp/shell/, the process-owned
// temp directory for shell helper scripts and control files. Such a script is a
// process artifact, not user content, so it lives here rather than in the job's
// workdir — a leaked file then sits in reconstructable state instead of dirtying
// the user's checkout.
func ShellTempDir() (string, error) {
	dir, err := SophiaTmpDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "shell"), nil
}

// SchedulesDir returns {LOCAL_MEMORY}/sophia/config/schedules/, the Schedule
// definition directory.
func SchedulesDir() (string, error) {
	dir, err := SophiaConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "schedules"), nil
}

// ScheduleStatesDir returns {LOCAL_MEMORY}/var/sophia/state/schedules/, the
// machine-local Schedule activation and runtime state directory.
func ScheduleStatesDir() (string, error) {
	dir, err := SophiaStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "schedules"), nil
}

// UsageStatsDir returns {LOCAL_MEMORY}/sophia/usage-stats/. Usage statistics
// live outside sophia/data as persistent configuration data.
func UsageStatsDir() (string, error) {
	dir, err := SophiaDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "usage-stats"), nil
}

// UsageStatsMonthFile returns {LOCAL_MEMORY}/sophia/usage-stats/YYYY-MM.json
// for the given time in the server's local timezone.
func UsageStatsMonthFile(t time.Time) (string, error) {
	dir, err := UsageStatsDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, t.Format("2006-01")+".json"), nil
}

// JobMetaDir returns {jobDir}/.meta/.
func JobMetaDir(jobDir string) string {
	return filepath.Join(jobDir, metaDir)
}

// JobMetaFilePath returns the job.json file path within a job directory
func JobMetaFilePath(jobDir string) string {
	return filepath.Join(jobDir, metaDir, jobMetaFile)
}

// UploadsDir returns {LOCAL_MEMORY}/sophia/data/uploads/, the persistent
// upload directory.
func UploadsDir() (string, error) {
	dir, err := SophiaDataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "uploads"), nil
}

// PersistentIMMediaDir returns {LOCAL_MEMORY}/sophia/data/uploads/im-media/,
// the directory for media referenced by durable records.
func PersistentIMMediaDir() (string, error) {
	dir, err := UploadsDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "im-media"), nil
}

// IMMediaCacheDir returns {LOCAL_MEMORY}/var/sophia/cache/im-media/, the
// disposable processing cache for IM media.
func IMMediaCacheDir() (string, error) {
	dir, err := SophiaCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "im-media"), nil
}

// LocalJobsDir contains the durable records of all Jobs on this backend.
func LocalJobsDir() string {
	dir, err := SophiaDataDir()
	if err != nil {
		panic(fmt.Sprintf("cannot resolve Jobs directory: %v", err))
	}
	return filepath.Join(dir, jobsDir)
}

func LocalJobDir(jobID string) string {
	return filepath.Join(LocalJobsDir(), jobID)
}

func LocalSessionsDir(jobID string) string {
	return filepath.Join(LocalJobDir(jobID), sessionsDir)
}

func LocalSessionDir(jobID, sessionID string) string {
	return filepath.Join(LocalSessionsDir(jobID), sessionID)
}

func IMJobMappingDir() string {
	dir, err := SophiaDataDir()
	if err != nil {
		panic(fmt.Sprintf("cannot resolve IM job mapping dir: %v", err))
	}
	return filepath.Join(dir, "im", "mappings")
}

// IMJobMappingFilePath returns {LOCAL_MEMORY}/sophia/data/im/mappings/{platform}/{chatID}.json.
func IMJobMappingFilePath(platform, chatID string) string {
	// chatID comes from third-party IM platforms; make sure it cannot escape
	// the IMJobMappingDir via path traversal or path separators.
	return filepath.Join(IMJobMappingDir(), safeExternalID(platform), safeExternalID(chatID)+".json")
}

// IMJobMappingLegacyFilePath returns the old flat layout used by early
// versions: {LOCAL_MEMORY}/sophia/data/im/mappings/{platform}_{chatID}.json.
//
// Kept for backward-compatible reads so existing deployments do not lose
// mappings after upgrading.
func IMJobMappingLegacyFilePath(platform, chatID string) string {
	return filepath.Join(IMJobMappingDir(), safeExternalID(platform)+"_"+safeExternalID(chatID)+".json")
}

// IMMessageDir returns {LOCAL_MEMORY}/sophia/data/im/{chatID}/, the persistent
// IM message directory for a chat.
func IMMessageDir(chatID string) string {
	dir, err := SophiaDataDir()
	if err != nil {
		panic(fmt.Sprintf("cannot resolve IM message dir: %v", err))
	}
	// chatID comes from third-party IM platforms; ensure it cannot traverse out
	// of {LOCAL_MEMORY}/sophia/data/im.
	return filepath.Join(dir, "im", safeExternalID(chatID))
}

// IMMessageFilePath returns {LOCAL_MEMORY}/sophia/data/im/{chatID}/YYYY-MM-DD.jsonl.
func IMMessageFilePath(chatID string, t time.Time) string {
	return filepath.Join(IMMessageDir(chatID), t.Format("2006-01-02")+".jsonl")
}

// safeExternalID normalizes an external identifier (e.g. chatID/platform)
// into a filesystem-safe single path component.
//
//   - For the common case (no separators and no ".."), it returns the input.
//   - If the input contains path traversal attempts, separators, null bytes,
//     or resolves to "." / ".." on its own, it returns a stable sha256-based
//     name so we stay within the intended directory without silently
//     collapsing distinct IDs.
//
// safeExternalID is applied to externally-supplied identifiers (bot IDs,
// platform names, chat IDs) before joining into a filesystem path.
//
// Rules:
//   - Empty input maps to the hash of the empty string rather than a fixed
//     literal like "_" so it can't collide with a caller who legitimately
//     passes "_" as an ID.
//   - Any path-traversal character (., .., /, \, NUL) or embedded ".." is
//     replaced with a deterministic sha256 of the raw ID so the mapping
//     stays stable across calls while staying within the intended dir.
func safeExternalID(id string) string {
	if id == "" ||
		id == "." || id == ".." ||
		strings.Contains(id, "..") ||
		strings.ContainsAny(id, "/\\") ||
		strings.ContainsRune(id, 0) {
		sum := sha256.Sum256([]byte(id))
		return "sha256-" + hex.EncodeToString(sum[:])
	}
	return id
}

// UserInputDir returns {LOCAL_MEMORY}/sophia/data/user-input/, the persistent
// flat user-input directory.
func UserInputDir() string {
	dir, err := SophiaDataDir()
	if err != nil {
		panic(fmt.Sprintf("cannot resolve user input dir: %v", err))
	}
	return filepath.Join(dir, "user-input")
}

// UserInputFilePath returns {LOCAL_MEMORY}/sophia/data/user-input/YYYY-MM-DD.jsonl for the
// given time in the server's local timezone.
func UserInputFilePath(t time.Time) string {
	return filepath.Join(UserInputDir(), t.Format("2006-01-02")+".jsonl")
}

// WeChatAccountsDir returns {LOCAL_MEMORY}/sophia/data/wechat/accounts/, the
// persistent WeChat account directory.
func WeChatAccountsDir() string {
	dir, err := SophiaDataDir()
	if err != nil {
		panic(fmt.Sprintf("cannot resolve wechat accounts dir: %v", err))
	}
	return filepath.Join(dir, "wechat", "accounts")
}

// WeChatSyncBufFile returns {LOCAL_MEMORY}/sophia/data/wechat/accounts/{botID}.sync.json.
// Used by the iLink long-poll monitor to persist get_updates_buf so reconnects
// after a restart resume from the last seen seq instead of replaying history.
func WeChatSyncBufFile(botID string) string {
	return filepath.Join(WeChatAccountsDir(), safeExternalID(botID)+".sync.json")
}

// WeChatUserTokensFile returns
// {LOCAL_MEMORY}/sophia/data/wechat/accounts/user_tokens.json. It persists the
// botID → fromUserID → latest ContextToken map so proactive sends
// (Replier.SendText) keep working across backend restarts and account changes.
func WeChatUserTokensFile() string {
	return filepath.Join(WeChatAccountsDir(), "user_tokens.json")
}

// WeChatOutboxDir returns the durable proactive-send queue directory. Each
// task is a standalone JSON file so enqueue/progress updates are atomic and a
// backend restart can resume from the last acknowledged chunk.
func WeChatOutboxDir() string {
	dir, err := SophiaDataDir()
	if err != nil {
		panic(fmt.Sprintf("cannot resolve wechat outbox dir: %v", err))
	}
	return filepath.Join(dir, "wechat", "outbox")
}

func WeChatOutboxTaskFile(taskID string) string {
	return filepath.Join(WeChatOutboxDir(), safeExternalID(taskID)+".json")
}

// TimerLedgerDir holds machine-local timer approvals and execution history.
func TimerLedgerDir() (string, error) {
	dir, err := ScheduleStatesDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "timers"), nil
}
