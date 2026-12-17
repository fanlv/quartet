package ios

import (
	"strings"
	"testing"
)

func TestInteractiveChatPagesNewestSessionAndKeepsGraphTargetScoped(t *testing.T) {
	source := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	for _, contract := range []string{
		"let interactiveSessions = detail.sessionIds ?? []",
		"loadInteractiveHistory(sessionIDs: interactiveSessions)",
		"guard let currentSessionID = nonEmptySessionIDs.last else { return }",
		"historySessionIDs = nonEmptySessionIDs",
		"func loadEarlierMessages(minimumTurns: Int, fillingViewport: Bool) async throws -> Int",
		"beforeCursor: beforeCursor",
		"preloadEarlierMessages()",
		"private static let historyPageSize = 80",
		"if requestedSession?.isEmpty == false, let sessionID",
		"idPrefix: isNewestInteractiveSession || isGraph ? nil : currentSessionID",
	} {
		if !strings.Contains(source, contract) {
			t.Fatalf("interactive history source contract missing %q", contract)
		}
	}
	client := iosSource(t, "Quartet/Core/Networking/APIClient.swift")
	for _, contract := range []string{
		`URLQueryItem(name: "paged", value: "true")`,
		`URLQueryItem(name: "before", value: beforeCursor)`,
	} {
		if !strings.Contains(client, contract) {
			t.Fatalf("paged history client contract missing %q", contract)
		}
	}
}

func TestAIProviderValidationStateIsVisibleAndRetried(t *testing.T) {
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")
	view := iosSource(t, "Quartet/Features/Chat/NewConversationView.swift")
	for _, contract := range []string{
		`case availability`,
		`availability == "pending_validation"`,
		`availability == "validating"`,
	} {
		if !strings.Contains(models, contract) {
			t.Fatalf("AI Provider DTO source contract missing %q", contract)
		}
	}
	for _, contract := range []string{
		"for attempt in 1...15",
		"try await Task.sleep(for: .seconds(2))",
		"aiProvider?.available != true",
		"重新检查",
	} {
		if !strings.Contains(view, contract) {
			t.Fatalf("AI Provider validation source contract missing %q", contract)
		}
	}
}

func TestStreamConnectionStateRemainsInternalToChat(t *testing.T) {
	source := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	for _, contract := range []string{
		"case connecting",
		"case live",
		"case reconnecting",
		"streamState = .offline",
		"self.streamState = .live",
		"if self.isGraph && !self.serverQueue.willContinue { self.stopStreaming() }",
	} {
		if !strings.Contains(source, contract) {
			t.Fatalf("SSE status source contract missing %q", contract)
		}
	}
	view := iosSource(t, "Quartet/Features/Chat/JobChatView.swift")
	for _, removedPresentation := range []string{
		"private var statusStrip",
		"Text(chat.streamStateLabel)",
		"var streamStateLabel",
	} {
		if strings.Contains(view, removedPresentation) {
			t.Fatalf("chat must not present connection/status chrome %q", removedPresentation)
		}
	}
}

func TestOpeningChatRefreshesThoughtLevelsForTheRestoredAIProviderAndModel(t *testing.T) {
	source := iosSource(t, "Quartet/Features/Chat/JobChatView.swift")
	appModel := iosSource(t, "Quartet/App/AppModel.swift")
	for _, contract := range []string{
		".task(id: thoughtLevelSelection)",
		"await refreshThoughtLevels(for: thoughtLevelSelection)",
		"appModel.relinkACPThoughtLevels(",
		"guard thoughtLevelSelection == selection, thoughtLevelRequestID == requestID",
		"chat.reconcileThoughtLevelID(currentThoughtLevelID)",
	} {
		if !strings.Contains(source, contract) {
			t.Fatalf("restored chat thought-level refresh contract missing %q", contract)
		}
	}
	for _, contract := range []string{
		"func relinkACPThoughtLevels(aiProviderType: String, modelID: String)",
		"target: .model",
		"aiProviderType: aiProviderType",
		"model: modelID",
	} {
		if !strings.Contains(appModel, contract) {
			t.Fatalf("thought-level refresh must use the AI Provider/model preview path: missing %q", contract)
		}
	}
}

func TestExistingChatCanSwitchModelAndThoughtLevelAndShowsAgentContext(t *testing.T) {
	chat := iosSource(t, "Quartet/Features/Chat/JobChatView.swift")
	home := iosSource(t, "Quartet/Features/Chat/NewConversationView.swift")
	composer := iosSource(t, "Quartet/Features/Chat/ChatComposerChips.swift")
	design := iosSource(t, "Quartet/Core/Design/QuartetTheme.swift")
	client := iosSource(t, "Quartet/Core/Networking/APIClient.swift")
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")

	for _, contract := range []string{
		`QuartetChoiceSheet(`,
		`choices: configurationOptions(for: picker)`,
		`favoriteIDs: picker == .model ? favoriteModelIDs : []`,
		`accessibilityPrefix: "chat-configuration-option"`,
		`orderedModels.map(QuartetChoice.composerModel)`,
		`aiProviderPreferences = try await appModel.aiProviderPreferences()`,
		`accessibilityIdentifier("chat-model-selector")`,
		`accessibilityIdentifier("chat-thought-level-selector")`,
		`appModel.setACPConfig(SetACPConfigRequest(`,
		`sessionId: sessionID`,
		`ChatComposerAgentFooter(`,
		`name: agentName ?? route.summary.agentId`,
		`workdir: agentWorkdir`,
		`gitBranch: gitBranch`,
		`gitBranch = response.branch`,
	} {
		if !strings.Contains(chat, contract) {
			t.Fatalf("existing-chat composer contract missing %q", contract)
		}
	}
	for _, contract := range []string{
		`QuartetChoiceSheet(`,
		`configurationButton(.aiProvider,`,
		`configurationButton(.model,`,
		`orderedModels.map(QuartetChoice.composerModel)`,
	} {
		if !strings.Contains(home, contract) {
			t.Fatalf("new-conversation composer contract missing %q", contract)
		}
	}
	_, choiceSheet, _ := strings.Cut(design, "struct QuartetChoiceSheet: View {")
	for _, contract := range []string{
		`choiceGroup(favoriteChoices, title: "收藏".localizedForApp)`,
		`choiceGroup(otherChoices, title: "其他模型".localizedForApp)`,
		`.padding(.top, 8)`,
		`.background(QuartetTheme.canvas)`,
	} {
		if !strings.Contains(choiceSheet, contract) {
			t.Fatalf("shared choice sheet contract missing %q", contract)
		}
	}
	if !strings.Contains(composer, `accessibilityIdentifier("agent-footer")`) {
		t.Fatal("the shared agent footer must retain its accessibility identifier")
	}
	if !strings.Contains(client, `path: "api/v1/git-branch"`) {
		t.Fatal("iOS client must expose the agent git-branch endpoint")
	}
	if !strings.Contains(models, "struct GitBranchResponse") {
		t.Fatal("iOS models must decode the agent git-branch response")
	}
	if strings.Contains(chat, `Label("历史会话", systemImage: "clock.arrow.circlepath")`) {
		t.Fatal("the chat history action must render as an icon-only button")
	}
}

func TestJobRouteAndIdempotentSendUsePersistedServerState(t *testing.T) {
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")
	client := iosSource(t, "Quartet/Core/Networking/APIClient.swift")
	jobsView := iosSource(t, "Quartet/Features/Jobs/JobsView.swift")
	chat := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")

	if !strings.Contains(jobsView, "aiProviderType: job.aiProviderId") || strings.Contains(jobsView, "aiProviderType: agent(for: job)?.defaultAIProvider") {
		t.Fatal("Job route must use the persisted Job AI Provider, never the mutable agent default")
	}
	for _, contract := range []string{
		"struct SendMessageResponse: Decodable",
		"let messageState: String?",
	} {
		if !strings.Contains(models, contract) {
			t.Fatalf("send response DTO source contract missing %q", contract)
		}
	}
	if !strings.Contains(client, "async throws -> SendMessageResponse") {
		t.Fatal("APIClient.sendMessage must return the receipt response")
	}
	for _, contract := range []string{
		`case "processing":`,
		`case "completed":`,
		`case "failed", "stopped", "interrupted":`,
		"requiresNewMessageID: true",
		"id: startsNewExecution ? UUID().uuidString.lowercased() : item.id",
	} {
		if !strings.Contains(chat, contract) {
			t.Fatalf("idempotent send source contract missing %q", contract)
		}
	}
}

func TestTerminalFailureUsesANewRetryIDAndDropsTheEchoedOutboxBubble(t *testing.T) {
	chat := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	applyStart := strings.Index(chat, "private func applyRunOutcome")
	if applyStart < 0 {
		t.Fatal("cannot locate applyRunOutcome")
	}
	applyBody := chat[applyStart:]
	if !strings.Contains(applyBody, "requiresNewMessageID: true") {
		t.Fatal("terminal failure must force an explicit retry to use a new clientMessageId")
	}
	if !strings.Contains(applyBody, "removeEchoedOutboxItems()") {
		t.Fatal("terminal failure must reconcile its optimistic bubble after history becomes durable")
	}
	markStart := strings.Index(chat, "private func markOutboxFailed")
	if markStart < 0 || !strings.Contains(chat[markStart:], "removeEchoedOutboxItems()") {
		t.Fatal("duplicate terminal receipts must also reconcile a now-persisted optimistic bubble")
	}
	if !strings.Contains(chat, "case .awaitingEcho, .failed:") {
		t.Fatal("history reconciliation must remove both awaiting and failed optimistic bubbles once their stable IDs are persisted")
	}
}

func TestOutboxFreezesTheEntireIdempotentRequestAcrossSameIDRetries(t *testing.T) {
	chat := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	for _, contract := range []string{
		"struct OutboxRequestContext",
		"let targetSessionID: String?",
		"let modelID: String?",
		"let aiProviderType: String?",
		"let thoughtLevelID: String?",
		"requestContext: currentRequestContext(bypassCommand: isInitialDraft)",
		"let startsNewExecution = item.retryRequiresNewMessageID",
		"? currentRequestContext(bypassCommand: item.isInitialDraft)",
		": item.requestContext",
		"createdAt: startsNewExecution ? Int64(Date().timeIntervalSince1970 * 1_000) : item.createdAt",
		"modelId: item.requestContext.modelID",
		"aiProviderType: item.requestContext.aiProviderType",
		"sessionId: item.requestContext.targetSessionID",
		"acpThoughtLevel: item.requestContext.thoughtLevelID",
		"remoteImagePaths: item.remoteImagePaths",
		"isTurnRunning = status == \"running\"",
	} {
		if !strings.Contains(chat, contract) {
			t.Fatalf("frozen outbox request contract missing %q", contract)
		}
	}
}

func TestCommandDuplicateAndInlineSSEDedupUseClientMessageID(t *testing.T) {
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")
	chat := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	if !strings.Contains(models, "let clientMessageId: String?") ||
		!strings.Contains(models, "case type, sessionId, clientMessageId") ||
		!strings.Contains(models, "clientMessageId = try values.decodeIfPresent(String.self, forKey: .clientMessageId)") {
		t.Fatal("ServerEvent must decode command clientMessageId for inline/SSE deduplication")
	}
	for _, contract := range []string{
		`response.status == "command_dispatched" || response.status == "command_duplicate"`,
		"applyCommandEvent(event, fallbackClientMessageID: itemID)",
		"private func applyCommandEvent(_ event: ServerEvent, fallbackClientMessageID: String? = nil)",
		"let messageID = event.clientMessageId ?? fallbackClientMessageID ?? UUID().uuidString",
		"id: messageID,",
		"kind: .system,",
		"outbox.removeAll { $0.id == messageID }",
	} {
		if !strings.Contains(chat, contract) {
			t.Fatalf("command duplicate source contract missing %q", contract)
		}
	}
}

func TestCreateJobUsesAStableIntentIDUntilTheSemanticPayloadChanges(t *testing.T) {
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")
	view := iosSource(t, "Quartet/Features/Chat/NewConversationView.swift")
	client := iosSource(t, "Quartet/Core/Networking/APIClient.swift")
	for _, contract := range []string{
		"let status: String?",
		"let clientMessageId: String?",
		"clientMessageId: String? = nil",
	} {
		if !strings.Contains(models, contract) {
			t.Fatalf("CreateJob DTO source contract missing %q", contract)
		}
	}
	for _, contract := range []string{
		"struct CreateJobIntentPayload: Equatable",
		"@Binding var createIntent: CreateJobIntent?",
		"return CreateJobIntentPayload(",
		"if createIntent?.payload != payload",
		"id: UUID().uuidString.lowercased()",
		"clientMessageId: createIntent.id",
		"createIntent = nil",
		"if isDefinitelyRejected(error)",
		"aiProviderType: payload.aiProviderType",
		"modelID: payload.modelID",
	} {
		if !strings.Contains(view, contract) {
			t.Fatalf("CreateJob intent source contract missing %q", contract)
		}
	}
	if !strings.Contains(client, "requestWasRejected: true") {
		t.Fatal("definite client-side/HTTP rejection must rotate the CreateJob intent ID")
	}
}

// The message queue reports the message the backend is running as `active`, and
// the run persists it before the AI Provider produces anything. Pagination only loads
// the newest page, so on a long turn that message is on disk but ABOVE the
// loaded window: "not in the list" must not be read as "not sent yet", or the
// user's own question renders below the replies to it.
func TestRunningQueueMessageOutsideTheWindowIsPinnedAboveItInsteadOfAppended(t *testing.T) {
	source := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	for _, contract := range []string{
		// Single placement helper shared by the queue snapshot and RUN_STARTED.
		"private func insertRunningQueueMessage(_ item: QueuedJobMessage, timestamp: Int64?, isOptimistic: Bool)",
		"insertRunningQueueMessage(active, timestamp: active.createdAt, isOptimistic: true)",
		"insertRunningQueueMessage(queued, timestamp: event.timestamp ?? queued.createdAt, isOptimistic: false)",
		// Older than the loaded window => pinned to its front, never appended.
		"if hasMoreEarlierMessages, let timestamp, timestamp < newestLoaded {",
		"pinned.isRoundHeadPinned = true",
		"messages.insert(pinned, at: 0)",
		// Not synthesised until the window it is placed against is known.
		"if historyWindowEstablished, !messages.contains(where: { $0.id == active.id }) {",
		// Backwards paging hands the position back to the real record.
		"let pinnedIDs = Set(messages.filter(\\.isRoundHeadPinned).map(\\.id))",
		"Set(messages.map(\\.id)).subtracting(pinnedIDs)",
		"prependEarlierPage(uniqueEarlier, into: messages, pageIDs: collectedIDs)",
	} {
		if !strings.Contains(source, contract) {
			t.Fatalf("running queue message placement contract missing %q", contract)
		}
	}
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")
	if !strings.Contains(models, "var isRoundHeadPinned: Bool") {
		t.Fatal("ChatMessage must carry the pinned round-head marker")
	}
}

// A newest-page reload describes only the tail of the transcript. Rebuilding
// the list from it drops the earlier pages the user scrolled in, and
// re-appending the live bubbles it cannot carry renders an older bubble below a
// newer one. Only a page for a different session may replace the list.
func TestNewestHistoryPageIsSplicedInsteadOfReplacingTheList(t *testing.T) {
	source := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	for _, contract := range []string{
		"private var loadedMessagesSessionID: String?",
		"applyNewestHistoryPage(historyMessages, sessionID: sessionID)",
		"applyNewestHistoryPage(combined, sessionID: currentSessionID)",
		"if loadedMessagesSessionID == sessionID || previousSessionIsInConversation {",
		"loadedMessagesSessionID.map { historySessionIDs.contains($0) } == true",
		"messages = Self.mergeLatestHistoryPage(existing: messages, page: page)",
		"static func mergeLatestHistoryPage(existing: [ChatMessage], page: [ChatMessage]) -> [ChatMessage]",
		// The page is a spine, not a rebuild: transient bubbles keep their slot.
		"guard let spineStart = body.firstIndex(where: { pagePositionByID[$0.id] != nil }) else {",
		"} else if !isSuperseded(message), isTransientBubble(message) {",
		"static func dedupedByID(_ messages: [ChatMessage]) -> [ChatMessage]",
	} {
		if !strings.Contains(source, contract) {
			t.Fatalf("newest page splice contract missing %q", contract)
		}
	}
	// The wholesale replace of the visible timeline must not come back.
	for _, banned := range []string{"messages = historyMessages", "messages = combined"} {
		if strings.Contains(source, banned) {
			t.Fatalf("newest page must not replace the visible timeline: found %q", banned)
		}
	}
}

// Pinning is pointless if the render window drops it: the timeline renders a
// window over the loaded history and the pinned round head sits at the very
// front, which is exactly what a tail-aligned window discards first.
func TestPinnedRoundHeadIsAlwaysRenderedOutsideTheTimelineWindow(t *testing.T) {
	view := iosSource(t, "Quartet/Features/Chat/JobChatView.swift")
	for _, contract := range []string{
		"private var pinnedRoundHeadCount: Int",
		"chat.messages.prefix(while: { $0.isRoundHeadPinned }).count",
		// Outside the window quota, always rendered in front of it.
		"return Array(chat.messages.prefix(pinnedCount)) + Array(body)",
		// The window skips a count of BODY entries, so the pinned head appearing or
		// disappearing cannot shift which record the window starts at.
		"let body = chat.messages.dropFirst(pinnedCount + hiddenTimelineMessageCount)",
		"max(0, chat.messages.count - pinnedRoundHeadCount)",
	} {
		if !strings.Contains(view, contract) {
			t.Fatalf("pinned round head rendering contract missing %q", contract)
		}
	}
}

// The render window is described by "how many earlier records to SKIP", never by
// "how many records to render". A length-based, tail-aligned window silently
// moves its own start every time streaming appends a bubble, which drops rows off
// the TOP of the list - above the viewport - and drags the reading position with
// it. A skip-based window is invariant under tail appends, under the merge that
// collapses streamed bubbles, and under a prepended page.
func TestTimelineWindowIsAnchoredByASkipCountNotALength(t *testing.T) {
	view := iosSource(t, "Quartet/Features/Chat/JobChatView.swift")
	for _, contract := range []string{
		"@State private var hiddenEarlierMessageCount: Int?",
		"private var hiddenTimelineMessageCount: Int {",
		// nil means tail-aligned; the moment the user starts reading upwards the
		// window start is pinned down so nothing can move it underneath them.
		"guard let fixed = hiddenEarlierMessageCount, fixed < timelineBodyCount else {",
		"return max(0, timelineBodyCount - ChatTimelineWindow.initialMessageCount)",
		"hiddenEarlierMessageCount = hiddenTimelineMessageCount\n        timelineMode = .browsing(anchor: chat.scrollAnchor)",
	} {
		if !strings.Contains(view, contract) {
			t.Fatalf("timeline window contract missing %q", contract)
		}
	}
	// A render-window LENGTH is exactly the representation this replaced.
	for _, banned := range []string{
		"visibleTimelineMessageCount",
		"effectiveTimelineMessageCount",
		"browsingMessageCount",
	} {
		if strings.Contains(view, banned) {
			t.Fatalf("the render window must not be described by a length: found %q", banned)
		}
	}
}

// Paging inserts a whole page ABOVE the viewport. Nothing in a scroll view
// preserves the reading position across that on its own, so the restore has to be
// an explicit command, and the anchor has to be a row that is actually in the
// viewport when paging starts - which is only guaranteed if paging triggers at the
// very top rather than a page early.
func TestBackwardsPagingRestoresTheReadingPositionExplicitly(t *testing.T) {
	view := iosSource(t, "Quartet/Features/Chat/JobChatView.swift")
	for _, contract := range []string{
		// Single-directional scrolling: commands only, no position written back to
		// state and no implicit repositioning on content change.
		"ScrollViewReader { proxy in",
		"proxy.scrollTo(anchorID, anchor: .top)",
		"proxy.scrollTo(\"chat-bottom\", anchor: .bottom)",
		// The anchor is the first rendered record, valid because paging only starts
		// once the user has reached the top sentinel.
		"let anchorID = automatically ? nil : timelineMessages.first(where: { !$0.isRoundHeadPinned })?.id",
		// Content change and restore land in the same view update, keyed off a
		// dedicated counter so streaming appends cannot trigger a restore.
		"private func requestTimelineAnchorRestore(_ anchorID: String) {",
		"timelineAnchorRestoreRequests &+= 1",
		".onChange(of: timelineAnchorRestoreRequests) { _, _ in\n                restorePendingTimelineAnchor(proxy)",
		"guard timelineMessages.contains(where: { $0.id == anchorID }) else { return }",
		// One gate covers reveal, fetch and restore, and it is only released by the
		// restore (or by an explicit cancel) - not by the state write that opened it.
		"guard !earlierPageLoadInFlight, pendingTimelineAnchorID == nil else { return }",
		// The top sentinel is unconditional and fixed-height: a conditional one stops
		// reporting visibility when it is removed, and a variable-height one adds and
		// removes content above the viewport.
		"static let earlierSentinelHeight: CGFloat = 1",
		".frame(height: ChatTimelineWindow.earlierSentinelHeight)",
	} {
		if !strings.Contains(view, contract) {
			t.Fatalf("earlier-page restore contract missing %q", contract)
		}
	}
	for _, banned := range []string{
		// A two-way bound position lets the scroll view write its own value back and
		// reposition content on its own schedule - unreproducible position jumps.
		".scrollPosition($timelineScrollPosition)",
		// Fetching a page early puts the anchor outside the viewport, which turns the
		// restore into a blind alignment that visibly jumps backwards.
		"earlierBufferSentinelIndex",
		// Launch-time priming prepends under a possibly-active gesture for no gain:
		// the model already prefetches the next page, so paging does not wait on IO.
		"primeEarlierTimelineBuffer",
	} {
		if strings.Contains(view, banned) {
			t.Fatalf("position restore must not rely on implicit behavior: found %q", banned)
		}
	}
	model := iosSource(t, "Quartet/Features/Chat/ChatViewModel.swift")
	for _, contract := range []string{
		// Re-reading the newest page of the SAME session splices it in, so the paging
		// cursor must survive: rewinding it makes every later page-up re-fetch pages
		// the list already holds and load nothing.
		"let continuesSameSession = loadedMessagesSessionID == sessionID && historySessionIDs == [sessionID]",
		"&& nonEmptySessionIDs.starts(with: historySessionIDs)",
		"private func updateHasMoreEarlierMessages() {",
		"pageInfo?.hasMoreBefore == true && pageInfo?.beforeCursor != nil",
		// Count distinct prompts across transport pages, with a hard attempt ceiling.
		"let pageLimit = fillingViewport ? 1 : 8",
		"for message in page.messages where knownIDs.insert(message.id).inserted {",
		"if turns >= minimumTurns || (!page.page.hasMoreBefore && page.sessionIndex == 0) { break }",
		"oldestIndex == oldestLoadedSessionIndex",
		// Several pages in one call may overlap each other, not just the list.
		"for message in collected where !seenIDs.contains(message.id) {",
	} {
		if !strings.Contains(model, contract) {
			t.Fatalf("earlier-page fetch contract missing %q", contract)
		}
	}
	if got := strings.Count(model, "guard !Task.isCancelled, historyGeneration == expectedGeneration"); got < 3 {
		t.Fatalf("a cancelled earlier-page load must not prepend history: got %d cancellation guards", got)
	}
}
