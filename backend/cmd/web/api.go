package main

import (
	"context"
	"net/http"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/app/server"
	"github.com/fanlv/quartet/backend/cmd/web/handler"
	"github.com/fanlv/quartet/backend/services/auth"
)

func registerRoutes(s *server.Hertz, h *handler.Handler) {
	// Registered outside the protected /api/v1 group so clients can discover
	// but kept under /api/v1/* so it rides the frontend's existing /api
	// proxy path without needing a second proxy rule.
	s.GET("/api/v1/health", healthHandler(h))
	s.POST("/api/v1/auth/init", h.AuthInit)
	s.POST("/api/v1/auth/login", h.AuthLogin)
	s.POST("/api/v1/push/revoke", h.TaskPushRevokeWithToken)

	api := s.Group("/api/v1", sessionAuthMiddleware(h.GetAuthService()))
	permit := func(permission auth.Permission) app.HandlerFunc {
		return permissionMiddleware(h.GetAuthService(), permission)
	}

	api.GET("/auth/me", h.AuthMe)
	api.PUT("/auth/me", h.AuthUpdateProfile)
	api.PUT("/auth/password", h.AuthChangePassword)
	api.POST("/auth/logout", h.AuthLogout)
	api.GET("/push/registrations/:installationId", permit(auth.PermissionJobRead), h.TaskPushStatus)
	api.PUT("/push/registrations/:installationId", permit(auth.PermissionJobRead), h.TaskPushRegister)
	api.DELETE("/push/registrations/:installationId", h.TaskPushRevoke)
	api.GET("/push/messages", permit(auth.PermissionJobRead), h.PushMessageList)
	api.GET("/push/messages/:messageId", permit(auth.PermissionJobRead), h.PushMessageGet)
	api.PUT("/push/messages/:messageId/read", permit(auth.PermissionJobRead), h.PushMessageMarkRead)
	api.POST("/push/messages", permit(auth.PermissionJobRead), permit(auth.PermissionIMSend), h.PushMessageSend)

	users := api.Group("/users")
	users.GET("", permit(auth.PermissionUsersRead), h.UserList)
	users.POST("", permit(auth.PermissionUsersManage), h.UserCreate)
	users.GET("/:userId", permit(auth.PermissionUsersRead), h.UserGet)
	users.PUT("/:userId", permit(auth.PermissionUsersManage), h.UserUpdate)
	users.DELETE("/:userId", permit(auth.PermissionUsersManage), h.UserDelete)
	users.POST("/:userId/reset-password", permit(auth.PermissionUsersManage), h.UserResetPassword)

	api.GET("/permissions", permit(auth.PermissionRolesRead), h.PermissionList)
	roles := api.Group("/roles")
	roles.GET("", permit(auth.PermissionRolesRead), h.RoleList)
	roles.POST("", permit(auth.PermissionRolesManage), h.RoleCreate)
	roles.GET("/:roleId", permit(auth.PermissionRolesRead), h.RoleGet)
	roles.PUT("/:roleId", permit(auth.PermissionRolesManage), h.RoleUpdate)
	roles.DELETE("/:roleId", permit(auth.PermissionRolesManage), h.RoleDelete)

	// Icon proxy: fetches an arbitrary caller-supplied http(s) URL server-side
	// and caches the bytes on disk. That is a server-side request forgery
	// primitive, so it stays behind auth — an unauthenticated version turns the
	// deployment into an open probe for anything the host can reach (LAN
	// services, cloud metadata endpoints). <img> cannot send a header, so the
	// same-origin browser requests carry the session cookie. Public shares use
	// a separate Job+AI Provider route that never accepts a caller-supplied URL.
	api.GET("/icon", permit(auth.PermissionAIProviderRead), h.IconProxy)

	aiProvider := api.Group("/ai-provider")
	codexAccounts := aiProvider.Group("/codex/accounts", permit(auth.PermissionAIProviderManage))
	codexAccounts.GET("", h.CodexAccountList)
	codexAccounts.GET("/current/usage", h.CodexAccountUsage)
	codexAccounts.GET("/:accountId/usage", h.CodexAccountUsage)
	codexAccounts.POST("/current/reset", h.CodexAccountReset)
	codexAccounts.POST("/login", h.CodexAccountLogin)
	codexAccounts.GET("/login/:loginId", h.CodexAccountLoginState)
	codexAccounts.POST("/login/:loginId/cancel", h.CodexAccountLoginCancel)
	codexAccounts.POST("/actions/:action", h.CodexAccountMutate)
	codexAccounts.POST("/:accountId/:action", h.CodexAccountMutate)
	codexAccounts.PUT("/:accountId", h.CodexAccountMutate)
	codexAccounts.DELETE("/:accountId", h.CodexAccountMutate)
	aiProvider.GET("/list", permit(auth.PermissionAIProviderRead), h.AIProviderList)
	// Complete management catalog: append-only built-ins followed by persisted
	// custom entries, with structured ACP startup definitions and capabilities.
	aiProvider.GET("/catalog", permit(auth.PermissionAIProviderRead), h.AIProviderCatalog)
	aiProvider.GET("/catalog/deleted", permit(auth.PermissionAIProviderRead), h.DeletedAIProviderCatalog)
	aiProvider.GET("/catalog/:aiProviderId", permit(auth.PermissionAIProviderRead), h.AIProviderCatalogDetail)
	// Batch display-info resolution for historical AI Provider references (old
	// session serve commands, graph node snapshots). Used by the chat view to
	// render AI Providers that were renamed or deleted since the history was made.
	aiProvider.POST("/display-info/resolve", permit(auth.PermissionAIProviderRead), h.AIProviderDisplayInfoResolve)
	// Live subscription / quota info for the Codex / Claude ACP AI Providers,
	// shown on the Home page. Refetched on every ai-provider-type switch.
	aiProvider.GET("/usage", permit(auth.PermissionAIProviderRead), h.AIProviderUsage)
	// Installed CLI version of a known ACP AI Provider, keyed by its serve command.
	// Backs the composer usage strip for AI Providers without a quota view.
	aiProvider.GET("/version", permit(auth.PermissionAIProviderRead), h.AIProviderVersion)
	// Management-page version inventory and controlled built-in upgrade flow.
	// Version checks are read-only and cached; upgrades execute only the preset
	// catalog steps for the route's AIProviderID.
	aiProvider.GET("/versions", permit(auth.PermissionAIProviderRead), h.AIProviderVersionCheck)
	aiProvider.POST("/:aiProviderId/upgrade", permit(auth.PermissionAIProviderManage), h.AIProviderUpgrade)
	// ACP live-config switch: change model / mode / thought_level and get the
	// refreshed selector lists back. Body carries an optional sessionId (live
	// session switch) or aiProviderType (Home session-less preview).
	aiProvider.POST("/config", permit(auth.PermissionJobExecute), h.SetACPConfig)
	// Built-in AI Provider installation: candidates are the not-installed,
	// not-deprecated catalog entries; install only accepts an AIProviderID and
	// executes the catalog's preset flow, then rechecks installation and
	// runs a full ACP validation.
	aiProvider.GET("/install/candidates", permit(auth.PermissionAIProviderRead), h.AIProviderInstallCandidates)
	aiProvider.POST("/install", permit(auth.PermissionAIProviderManage), h.AIProviderInstall)
	aiProvider.POST("/:aiProviderId/uninstall", permit(auth.PermissionAIProviderManage), h.AIProviderUninstall)
	aiProvider.POST("/custom", permit(auth.PermissionAIProviderManage), h.CreateCustomAIProvider)
	aiProvider.PUT("/custom/:aiProviderId", permit(auth.PermissionAIProviderManage), h.UpdateCustomAIProvider)
	aiProvider.POST("/custom/:aiProviderId/restore", permit(auth.PermissionAIProviderManage), h.RestoreCustomAIProvider)
	aiProvider.POST("/:aiProviderId/revalidate", permit(auth.PermissionAIProviderManage), h.RevalidateAIProvider)
	aiProvider.GET("/:aiProviderId/authentication", permit(auth.PermissionAIProviderManage), h.AIProviderAuthenticationInfo)
	aiProvider.POST("/:aiProviderId/authentication", permit(auth.PermissionAIProviderManage), h.StartAIProviderAuthentication)
	aiProvider.GET("/:aiProviderId/authentication/:attemptId", permit(auth.PermissionAIProviderManage), h.AIProviderAuthenticationAttempt)
	aiProvider.POST("/:aiProviderId/authentication/:attemptId/cancel", permit(auth.PermissionAIProviderManage), h.CancelAIProviderAuthentication)
	aiProvider.GET("/custom/:aiProviderId/delete-impact", permit(auth.PermissionAIProviderManage), h.CustomAIProviderDeleteImpact)
	aiProvider.POST("/custom/:aiProviderId/delete", permit(auth.PermissionAIProviderManage), h.DeleteCustomAIProvider)

	api.GET("/list-dir", permit(auth.PermissionFileRead), h.ListDir)
	api.POST("/mkdir", permit(auth.PermissionFileWrite), h.MkDir)
	api.POST("/read-file", permit(auth.PermissionFileRead), h.ReadFile)
	api.POST("/write-file", permit(auth.PermissionFileWrite), h.WriteFile)
	api.GET("/serve-file", permit(auth.PermissionFileRead), h.ServeFile)
	api.GET("/file-exists", permit(auth.PermissionFileRead), h.FileExists)
	api.GET("/search-files", permit(auth.PermissionFileRead), h.SearchFiles)
	// Current git branch for a directory (composer workspace tag).
	api.GET("/git-branch", permit(auth.PermissionFileRead), h.GitBranch)

	api.POST("/upload-file", permit(auth.PermissionFileWrite), h.UploadFile)

	api.GET("/recent-dirs", permit(auth.PermissionWorkspaceRead), h.GetRecentDirs)
	api.POST("/recent-dirs", permit(auth.PermissionWorkspaceWrite), h.AddRecentDir)

	api.POST("/terminal", permit(auth.PermissionTerminalOpen), h.TerminalPrepare)
	api.GET("/terminal/:terminalId", permit(auth.PermissionTerminalOpen), h.TerminalConnect)

	sessions := api.Group("/sessions")
	sessions.GET("/:sessionId/messages", permit(auth.PermissionJobRead), h.GetSessionMessages)
	sessions.GET("/:sessionId/token-usage", permit(auth.PermissionJobRead), h.GetSessionTokenUsage)

	prompt := api.Group("/prompt")
	prompt.POST("/get", permit(auth.PermissionConfigRead), h.GetPrompt)
	prompt.POST("/save", permit(auth.PermissionConfigWrite), h.SavePrompt)

	config := api.Group("/config")

	settings := config.Group("/settings")
	settings.GET("/get", permit(auth.PermissionConfigRead), h.GetSettings)
	settings.POST("/save", permit(auth.PermissionConfigWrite), h.SaveSettings)
	settings.PUT("/language", permit(auth.PermissionConfigWrite), h.SaveLanguage)
	settings.GET("/title-generation-ai-provider", permit(auth.PermissionConfigRead), h.GetTitleGenerationAIProvider)
	settings.PUT("/title-generation-ai-provider", permit(auth.PermissionConfigWrite), h.SaveTitleGenerationAIProvider)
	settings.GET("/group-reply-ai-provider", permit(auth.PermissionConfigRead), h.GetGroupReplyAIProvider)
	settings.PUT("/group-reply-ai-provider", permit(auth.PermissionConfigWrite), h.SaveGroupReplyAIProvider)
	settings.GET("/im-session-ai-provider", permit(auth.PermissionConfigRead), h.GetIMSessionAIProvider)
	settings.PUT("/im-session-ai-provider", permit(auth.PermissionConfigWrite), h.SaveIMSessionAIProvider)
	settings.PUT("/ai-provider/:aiProviderId/env", permit(auth.PermissionConfigWrite), h.SaveAIProviderEnvVars)
	settings.GET("/ai-provider/:aiProviderId/proxy", permit(auth.PermissionConfigRead), h.GetAIProviderProxyBinding)
	settings.PUT("/ai-provider/:aiProviderId/proxy", permit(auth.PermissionConfigWrite), h.SaveAIProviderProxyBinding)
	settings.PUT("/ai-provider/:aiProviderId/prefs", permit(auth.PermissionConfigWrite), h.SaveAIProviderPrefs)

	messagePresets := config.Group("/message-presets")
	messagePresets.GET("/effective", permit(auth.PermissionWorkspaceRead), h.EffectiveMessagePresets)
	messagePresets.GET("/global", permit(auth.PermissionConfigRead), h.GetGlobalMessagePresets)
	messagePresets.PUT("/global", permit(auth.PermissionConfigWrite), h.SaveGlobalMessagePresets)
	messagePresets.GET("/workspaces/:id", permit(auth.PermissionWorkspaceRead), h.GetWorkspaceMessagePresets)
	messagePresets.PUT("/workspaces/:id", permit(auth.PermissionWorkspaceWrite), h.SaveWorkspaceMessagePresets)
	messagePresets.GET("/orphans", permit(auth.PermissionConfigRead), h.ListOrphanMessagePresets)
	messagePresets.DELETE("/orphans/:id", permit(auth.PermissionConfigWrite), h.DeleteOrphanMessagePresets)
	messagePresets.POST("/orphans/:id/rebind", permit(auth.PermissionConfigWrite), permit(auth.PermissionWorkspaceWrite), h.RebindOrphanMessagePresets)

	// WeChat (iLink) routes — scan-to-login, account management, and
	// first-contact approval. See backend/cmd/web/handler/wechat_login_api.go.
	wx := api.Group("/wechat")
	wx.POST("/login/start", permit(auth.PermissionIMManage), h.WeChatLoginStart)
	wx.GET("/login/status", permit(auth.PermissionIMRead), h.WeChatLoginStatus)
	wx.GET("/accounts", permit(auth.PermissionIMRead), h.WeChatAccounts)
	wx.POST("/logout", permit(auth.PermissionIMManage), h.WeChatLogout)
	wx.GET("/pending", permit(auth.PermissionIMRead), h.WeChatPending)
	wx.POST("/pending/dismiss", permit(auth.PermissionIMManage), h.WeChatPendingDismiss)
	wx.POST("/admin/add", permit(auth.PermissionIMManage), h.WeChatAdminAdd)
	wx.POST("/admin/remove", permit(auth.PermissionIMManage), h.WeChatAdminRemove)
	// Proactive push (scheduled jobs / scripts) — not reply-driven.
	wx.GET("/outbox/status", permit(auth.PermissionIMRead), h.WeChatOutboxStatus)
	wx.POST("/send", permit(auth.PermissionIMSend), h.WeChatSend)
	wx.GET("/outbox/:taskId", permit(auth.PermissionIMRead), h.WeChatOutboxGet)

	// Log viewer routes.
	logs := api.Group("/logs")
	logs.GET("/list", permit(auth.PermissionLogsRead), h.LogsList)
	logs.POST("/clear", permit(auth.PermissionLogsManage), h.LogsClear)
	logs.POST("/level", permit(auth.PermissionLogsManage), h.LogsSetLevel)
	logs.POST("/frontend", permit(auth.PermissionLogsReport), h.LogsFrontendReport)

	// Skill management routes
	skills := api.Group("/skills")
	skills.GET("/list", permit(auth.PermissionSkillsRead), h.SkillList)
	skills.POST("/install-project-tools", permit(auth.PermissionSkillsManage), h.SkillInstallProjectTools)
	skills.POST("/add", permit(auth.PermissionSkillsManage), h.SkillAdd)
	skills.POST("/remove", permit(auth.PermissionSkillsManage), h.SkillRemove)
	// No "check" route on purpose: the skills CLI's `check` verb is an alias of
	// `update`, so a read-looking endpoint would silently upgrade every skill.
	skills.POST("/update", permit(auth.PermissionSkillsManage), h.SkillUpdate)
	skills.GET("/find", permit(auth.PermissionSkillsRead), h.SkillFind)

	// Graph workflow config routes (config management only; runtime execution
	// is owned by a separate module). These config routes stay auth-only; the
	// read-only run status/events for a *shared* graph job are exposed under
	// /api/v1/public/* further below (see the pub group).
	graph := api.Group("/graph")
	graph.POST("/workflow", permit(auth.PermissionWorkflowWrite), h.CreateGraphWorkflow)
	graph.GET("/workflow/list", permit(auth.PermissionWorkflowRead), h.ListGraphWorkflows)
	graph.POST("/workflow/validate", permit(auth.PermissionWorkflowRead), h.ValidateGraphWorkflow)
	graph.GET("/workflow/:workflowId", permit(auth.PermissionWorkflowRead), h.GetGraphWorkflow)
	graph.PUT("/workflow/:workflowId", permit(auth.PermissionWorkflowWrite), h.UpdateGraphWorkflow)
	graph.DELETE("/workflow/:workflowId", permit(auth.PermissionWorkflowWrite), h.DeleteGraphWorkflow)
	graph.POST("/run/start", permit(auth.PermissionWorkflowExecute), h.StartGraphRun)

	// Job routes
	jobGroup := api.Group("/job")
	jobGroup.POST("/create", permit(auth.PermissionJobExecute), h.JobCreate)
	jobGroup.GET("/list", permit(auth.PermissionJobRead), h.JobList)
	jobGroup.GET("/observations", permit(auth.PermissionJobRead), h.JobObservations)
	jobGroup.GET("/:jobId", permit(auth.PermissionJobRead), h.JobGet)
	jobGroup.DELETE("/:jobId", permit(auth.PermissionJobManage), h.JobDelete)
	jobGroup.PUT("/:jobId/title", permit(auth.PermissionJobManage), h.JobUpdateTitle)
	jobGroup.PUT("/:jobId/pin", permit(auth.PermissionJobManage), h.JobUpdatePin)
	jobGroup.POST("/:jobId/message", permit(auth.PermissionJobExecute), h.JobMessage)
	jobGroup.GET("/:jobId/message-queue", permit(auth.PermissionJobRead), h.JobMessageQueue)
	jobGroup.DELETE("/:jobId/message-queue/:messageId", permit(auth.PermissionJobExecute), h.JobMessageQueueDelete)
	jobGroup.POST("/:jobId/message-queue/continue", permit(auth.PermissionJobExecute), h.JobMessageQueueContinue)
	jobGroup.POST("/:jobId/stop", permit(auth.PermissionJobExecute), h.JobStop)
	jobGroup.GET("/:jobId/events", permit(auth.PermissionJobRead), h.JobEvents)
	jobGroup.POST("/:jobId/viewer-state", permit(auth.PermissionJobRead), h.JobViewerState)
	jobGroup.GET("/:jobId/graph-run", permit(auth.PermissionJobRead), h.GetJobGraphRunStatus)
	jobGroup.GET("/:jobId/graph-run/events", permit(auth.PermissionJobRead), h.JobGraphRunEvents)
	jobGroup.GET("/:jobId/graph-run/hooks", permit(auth.PermissionJobRead), h.JobGraphRunHooks)
	jobGroup.POST("/:jobId/graph-run/stop", permit(auth.PermissionJobExecute), h.StopJobGraphRun)
	jobGroup.POST("/:jobId/graph-run/step-stop", permit(auth.PermissionJobExecute), h.StepStopJobGraphRun)
	jobGroup.POST("/:jobId/graph-run/session-stop", permit(auth.PermissionJobExecute), h.SessionStopJobGraphRun)
	jobGroup.POST("/:jobId/graph-run/cancel-stop", permit(auth.PermissionJobExecute), h.CancelStopJobGraphRun)
	jobGroup.POST("/:jobId/graph-run/resume", permit(auth.PermissionJobExecute), h.ResumeJobGraphRun)
	jobGroup.POST("/:jobId/graph-run/continue", permit(auth.PermissionJobExecute), h.ContinueJobGraphRun)
	jobGroup.PUT("/:jobId/graph-run/version", permit(auth.PermissionJobExecute), h.UpdateJobGraphRunVersion)
	jobGroup.DELETE("/:jobId/graph-run", permit(auth.PermissionJobManage), h.DeleteJobGraphRun)

	agents := api.Group("/agent")
	agents.GET("/list", h.AgentList)
	agents.GET("/default-workdir", permit(auth.PermissionConfigRead), h.WorkspaceDefaultWorkdir)
	agents.GET("/:id/avatar", h.AgentAvatar)
	agents.GET("/:id", permit(auth.PermissionConfigRead), h.AgentGet)
	agents.POST("/create", permit(auth.PermissionConfigWrite), h.AgentCreate)
	agents.PATCH("/:id", permit(auth.PermissionConfigWrite), h.AgentUpdate)
	agents.DELETE("/:id", permit(auth.PermissionConfigWrite), h.AgentDelete)
	agents.PUT("/:id/favorite", permit(auth.PermissionConfigWrite), h.AgentFavorite)
	agents.PUT("/order", permit(auth.PermissionConfigWrite), h.AgentReorder)
	agents.POST("/regenerate-colors", permit(auth.PermissionConfigWrite), h.AgentRegenerateColors)

	// Compatibility routes for clients and features that still pass scope IDs.
	wsGroup := api.Group("/workspace")
	wsGroup.POST("/create", permit(auth.PermissionConfigWrite), h.WorkspaceCreate)
	wsGroup.GET("/list", permit(auth.PermissionWorkspaceRead), h.WorkspaceList)
	wsGroup.GET("/default-workdir", permit(auth.PermissionWorkspaceRead), h.WorkspaceDefaultWorkdir)
	wsGroup.POST("/regenerate-colors", permit(auth.PermissionConfigWrite), h.WorkspaceRegenerateColors)
	wsGroup.PUT("/order", permit(auth.PermissionConfigWrite), h.WorkspaceReorder)
	wsGroup.GET("/:id", permit(auth.PermissionWorkspaceRead), h.WorkspaceGet)
	wsGroup.PATCH("/:id", permit(auth.PermissionConfigWrite), h.WorkspaceUpdate)
	wsGroup.PUT("/:id/favorite", permit(auth.PermissionConfigWrite), h.WorkspaceUpdateFavorite)
	wsGroup.DELETE("/:id", permit(auth.PermissionConfigWrite), h.WorkspaceDelete)

	// Usage stats routes
	statsGroup := api.Group("/stats")
	statsGroup.GET("/usage", permit(auth.PermissionStatsRead), h.StatsUsage)
	statsGroup.GET("/system", permit(auth.PermissionStatsRead), h.StatsSystem)

	// System operation routes.
	systemGroup := api.Group("/system")
	systemGroup.POST("/restart-web", permit(auth.PermissionSystemManage), h.SystemRestartWeb)
	aiProviderProxy := systemGroup.Group("/ai-provider-proxy", permit(auth.PermissionSystemManage))
	aiProviderProxy.GET("", h.AIProviderProxyStatus)
	aiProviderProxy.POST("/operations", h.StartAIProviderProxyOperation)
	aiProviderProxy.POST("/operations/:operationId/cancel", h.CancelAIProviderProxyDownload)
	aiProviderProxy.DELETE("/subscriptions/:subscriptionId", h.DeleteAIProviderProxySubscription)
	apns := systemGroup.Group("/apns", permit(auth.PermissionSystemManage))
	apns.GET("", h.APNSSettings)
	apns.POST("/keys", h.APNSUploadKey)
	apns.POST("/keys/:keyId/enable", h.APNSEnableKey)
	apns.POST("/keys/:keyId/disable", h.APNSDisableKey)
	apns.POST("/keys/:keyId/test", h.APNSTestKey)
	apns.DELETE("/keys/:keyId", h.APNSDeleteKey)
	systemGroup.GET("/storage", permit(auth.PermissionSystemManage), h.StorageOverview)
	systemGroup.POST("/storage/refresh", permit(auth.PermissionSystemManage), h.StorageRefresh)
	systemGroup.POST("/storage/cleanup", permit(auth.PermissionSystemManage), h.StorageCleanup)
	systemGroup.POST("/storage/history-cleanup/preview", permit(auth.PermissionSystemManage), h.StorageHistoryPreview)
	systemGroup.POST("/storage/history-cleanup", permit(auth.PermissionSystemManage), h.StorageHistoryCleanup)

	// Schedule routes
	schGroup := api.Group("/schedule")
	schGroup.POST("/create", permit(auth.PermissionScheduleWrite), h.ScheduleCreate)
	schGroup.POST("/preview", permit(auth.PermissionScheduleWrite), h.SchedulePreview)
	schGroup.GET("/executions", permit(auth.PermissionScheduleRead), h.ScheduleExecutions)
	schGroup.GET("/sessions", permit(auth.PermissionScheduleRead), permit(auth.PermissionJobRead), h.ScheduleSessions)
	schGroup.POST("/:scheduleId/preview", permit(auth.PermissionScheduleWrite), h.SchedulePreview)
	schGroup.GET("/list", permit(auth.PermissionScheduleRead), h.ScheduleList)
	schGroup.GET("/:scheduleId", permit(auth.PermissionScheduleRead), h.ScheduleGet)
	schGroup.PUT("/:scheduleId", permit(auth.PermissionScheduleWrite), h.ScheduleUpdate)
	schGroup.DELETE("/:scheduleId", permit(auth.PermissionScheduleWrite), h.ScheduleDelete)
	schGroup.POST("/:scheduleId/run", permit(auth.PermissionScheduleExecute), h.ScheduleRun)

	// Share/Unshare routes (auth required)
	jobGroup.POST("/:jobId/share", permit(auth.PermissionJobShare), h.JobShare)
	jobGroup.POST("/:jobId/unshare", permit(auth.PermissionJobShare), h.JobUnshare)

	// File share routes (auth required)
	fileShare := api.Group("/file-share")
	fileShare.POST("/create", permit(auth.PermissionFileShare), h.FileShareCreate)
	fileShare.POST("/delete", permit(auth.PermissionFileShare), h.FileShareDelete)
	fileShare.GET("/get", permit(auth.PermissionFileShare), h.FileShareGet)

	// Public read-only routes (no auth, validated by shareToken)
	pub := s.Group("/api/v1/public", shareTokenMiddleware(h.GetJobService()))
	pub.GET("/job/:jobId", h.JobGet)
	pub.GET("/job/:jobId/ai-providers/:aiProviderId/icon", h.PublicJobAIProviderIcon)
	pub.GET("/job/:jobId/events", h.JobEvents)
	pub.GET("/sessions/:sessionId/messages", h.PublicGetSessionMessages)
	pub.GET("/serve-file", h.PublicServeFile)
	// Graph jobs store their per-node sessions under GraphSessionIDs, not
	// SessionIDs. The shared chat view derives the session sidebar from the
	// run's instances, so a shared graph job needs these two read-only run
	// endpoints to surface any sessions at all. Only the GET status + GET
	// events stream are exposed; every action/version route stays auth-only.
	pub.GET("/job/:jobId/graph-run", h.GetJobGraphRunStatus)
	pub.GET("/job/:jobId/graph-run/events", h.JobGraphRunEvents)
	pub.GET("/job/:jobId/graph-run/hooks", h.JobGraphRunHooks)
	// Public file preview routes (no auth, validated by fileShareToken)
	filePub := s.Group("/api/v1/public/file-preview")
	filePub.GET("/read-file", h.PublicReadFile)
	filePub.GET("/serve-file", h.PublicServeSharedFile)

	// No-matching-route fallback: serve the front-end static build for non-API
	// paths (with SPA index fallback) and a JSON 404 for unknown /api paths.
	// Registered last so it only catches what the concrete routes above miss.
	registerStaticFallback(s)
}

func healthHandler(h *handler.Handler) app.HandlerFunc {
	return func(ctx context.Context, c *app.RequestContext) {
		// The endpoint stays unauthenticated so clients can select the init, login,
		// recovery, or ready flow without probing any business service.
		state, stateError := h.AuthStatus()
		c.JSON(http.StatusOK, map[string]any{
			"status":     "ok",
			"time":       time.Now().Format(time.RFC3339),
			"buildTime":  buildTime,
			"instanceId": serverInstanceID,
			"authState":  state,
			"authError":  stateError,
		})
	}
}
