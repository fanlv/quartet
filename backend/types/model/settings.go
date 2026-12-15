package model

import "encoding/json"

// ACPEnvVarEntry is one persisted environment-variable setting for an ACP
// AI Provider. It lives in the shared model layer because both the HTTP API and the
// settings service exchange this value; repository only owns its persistence.
type ACPEnvVarEntry struct {
	Key     string `json:"key"`
	Value   string `json:"value"`
	Enabled bool   `json:"enabled"`
}

// AIProviderPrefs holds per-AI Provider UI defaults edited in Settings.
type AIProviderPrefs struct {
	FavoriteModelIDs    []string `json:"favorite_model_ids,omitempty"`
	DefaultModelID      string   `json:"default_model_id,omitempty"`
	DefaultMode         string   `json:"default_mode,omitempty"`
	DefaultThoughtLevel string   `json:"default_thought_level,omitempty"`
}

// Settings is the shared settings contract used by the API and config service.
// The repository persists this model but does not own its schema.
type Settings struct {
	Username  string `json:"username"`
	AvatarURL string `json:"avatar_url"`

	FileLinkOrigin string `json:"file_link_origin,omitempty"`

	// Language is the interface language preference ("zh" or "en"). It is
	// persisted so every client that reaches this instance shares one choice
	// instead of each browser origin keeping its own.
	Language string `json:"language,omitempty"`

	TitleGenerationAIProvider *AIProviderRoleConfig       `json:"title_generation_ai_provider,omitempty"`
	GroupReplyAIProvider      *AIProviderRoleConfig       `json:"group_reply_ai_provider,omitempty"`
	IMSessionAIProvider       *IMSessionAIProviderConfig  `json:"im_session_ai_provider,omitempty"`
	ACPEnvVars                map[string][]ACPEnvVarEntry `json:"acp_env_vars,omitempty"`
	ACPEnvVersions            map[string]int64            `json:"acp_env_versions,omitempty"`
	ACPProxyBindings          map[string]bool             `json:"acp_proxy_bindings,omitempty"`
	AIProviderPrefs           map[string]AIProviderPrefs  `json:"ai_provider_prefs,omitempty"`
	LarkAppID                 string                      `json:"lark_app_id,omitempty"`
	LarkAppSecret             string                      `json:"lark_app_secret,omitempty"`
	LarkIMAdminSenderID       string                      `json:"lark_im_admin_sender_id,omitempty"`
	LarkIMSophiaSenderID      string                      `json:"lark_im_sophia_sender_id,omitempty"`
	IMAgentID                 string                      `json:"im_agent_id,omitempty"`
	WeChatAdminIDs            []string                    `json:"wechat_admin_ids,omitempty"`
	EndHookScript             string                      `json:"end_hook_script,omitempty"`
	EndHookSkipWhenWatched    *bool                       `json:"end_hook_skip_when_watched,omitempty"`
}

// GeneralSettingsUpdate contains the values owned by the general settings form.
type GeneralSettingsUpdate struct {
	AvatarURL              string  `json:"avatar_url"`
	EndHookScript          string  `json:"end_hook_script"`
	EndHookSkipWhenWatched bool    `json:"end_hook_skip_when_watched"`
	FileLinkOrigin         *string `json:"file_link_origin,omitempty"`
}

// EndHookSkipsWatchedJob reports whether an interactive end hook should stay
// quiet while the Job has a visible live viewer. Missing config keeps the
// historical default of suppressing the hook.
func (s *Settings) EndHookSkipsWatchedJob() bool {
	if s == nil || s.EndHookSkipWhenWatched == nil {
		return true
	}
	return *s.EndHookSkipWhenWatched
}

// UnmarshalJSON adopts the legacy graph_end_hook_script key when the current
// end_hook_script is absent.
func (s *Settings) UnmarshalJSON(data []byte) error {
	type alias Settings
	var raw struct {
		alias
		LegacyGraphEndHookScript string `json:"graph_end_hook_script,omitempty"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*s = Settings(raw.alias)
	if s.EndHookScript == "" {
		s.EndHookScript = raw.LegacyGraphEndHookScript
	}
	return nil
}
