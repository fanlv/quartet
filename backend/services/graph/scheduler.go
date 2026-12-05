package graph

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/pkg/shellhook"
	"github.com/fanlv/quartet/backend/types/model"
)

// DAG ready-queue scheduler (§2 执行引擎：就绪队列调度器) with loop-subgraph
// driving (step 13). Covers steps 9/10/11 (branch/join/concurrency) and now 13:
//
//   - 入边计数 + 边三态机：每实例记未满足入边数，入口先就绪；实例完成后把出边
//     标记 active/pruned，下游计数减一、归零即裁决。
//   - 并发执行：就绪业务结点并发跑，单一信号量是整个 run 的全局并发上界（主图
//     与所有〔含嵌套〕循环子图共享）；start/end/循环容器不占名额、不执行；结果
//     回收与落库都在调度 goroutine 单写者完成。
//   - If-Else 剪枝：对可见快照求条件，只激活 yes/no 一条、另一条剪枝；全入边
//     剪枝则自身剪枝并向下游传播（防 join 永久等待）。
//   - 汇总 join：多入边等全部入边解析，≥1 激活则执行、全剪枝则跳过并传播。
//   - 循环子图驱动：固定次数 / 直到条件 do-while / 0 次跳过 / 内部唯一入口 /
//     内部 end 轮末 join / 跨轮累积快照 / 嵌套循环（见 loop.go）。
//
// Concurrency model: a single scheduler goroutine owns ALL mutable run state
// (instances, edges, variables, in-edge counts, scope/loop state, progress) and
// is the only writer to disk. Worker goroutines run only the pure node
// execution and send their result back over a channel — no shared mutable
// state, no locks.
//
// Instance-key model: all run-time maps are keyed by the instance-key STRING
// (instanceKeyString of {NodeID, Iterations}). In the main graph the iteration
// prefix is empty, so a key degenerates to the node ID and behaviour matches the
// pre-loop scheduler exactly.

// readyItem is a decided-active business instance awaiting dispatch, carrying
// the visible variable snapshot computed at decision time and the scope it
// belongs to (main graph or a loop iteration). inflowSession is the session
// flowing in along the instance's in-edges (§3 会话血缘): an `inherit` AI 提供商
// forks from it, other nodes pass it through as their outflow.
type readyItem struct {
	node          model.GraphNode
	outEdges      []model.GraphEdge
	run           *model.GraphRun
	runConfig     model.GraphRunConfig
	disabled      map[string]struct{}
	key           model.GraphInstanceKey
	visible       map[string]string
	writers       map[string]string
	scope         *scopeRun
	inflowSession string
	// loopVars carries the QUARTET_LOOP_* iteration context of the innermost
	// enclosing loop (nil in the main scope). Computed at enqueue time from the
	// live scope and threaded to executeNode so it can be injected into the shell
	// env and the {{...}} substitution without polluting the persisted snapshot.
	loopVars map[string]string
}

// nodeResult is a worker's completion report.
type nodeResult struct {
	node          model.GraphNode
	outEdges      []model.GraphEdge
	key           model.GraphInstanceKey
	scope         *scopeRun
	visible       map[string]string // snapshot the node executed against
	writers       map[string]string // variables written by concrete upstream nodes
	inflowSession string            // session that flowed into the node
	outcome       nodeOutcome       // raw output + named outputs + control signals
	err           error
}

// sessionOpened is a worker's early "I opened my session" signal, sent before
// the AI Provider runs so the scheduler can surface the node's display session (and
// its just-persisted user message) the instant work starts rather than only at
// completion. Keyed by the full instance key so it matches per-iteration loop
// instances. Sent non-blocking by the worker; applied by handleSessionOpened on
// the scheduler goroutine (sole writer of sc.instances).
type sessionOpened struct {
	key       model.GraphInstanceKey
	sessionID string
}

// scheduler holds the in-memory run state for one GraphRun execution. Only the
// scheduler goroutine touches these fields.
type scheduler struct {
	svc    *serviceImpl
	run    *model.GraphRun
	runner Runner
	jobs   JobStateSink

	cfg      model.GraphConfig
	disabled map[string]struct{}

	nodesByID map[string]model.GraphNode
	outEdges  map[string][]model.GraphEdge
	inDegree  map[string]int    // intra-scope static in-edge count by node ID
	loopEntry map[string]string // loop container ID -> its single subgraph entry node ID

	inRemaining  map[string]int                // unresolved in-edge count by instance-key string
	anyActive    map[string]bool               // any in-edge activated, by instance-key string
	contribs     map[string][]UpstreamSnapshot // active in-edge contributions, by instance-key string
	writersByKey map[string]map[string]string

	instances map[string]model.GraphInstanceState
	edges     map[string]model.GraphEdgeState
	varsByKey map[string]map[string]string

	mainScope *scopeRun

	ready          []readyItem
	endReached     bool
	failed         bool
	stopScheduling bool // STOP_WORKFLOW: stop dispatching, terminate with early success
	// awaitingInput is set when a clarify node parked the run waiting for human
	// input: its instance is held in awaitingInput status with unresolved
	// out-edges. Once the dispatchable frontier drains, the run settles into
	// GraphRunStatusAwaitingInput (finishAwaiting) rather than its natural end.
	awaitingInput bool

	// Run-control state (steps 15/16). All mutated only by the scheduler
	// goroutine in response to a controlSignal delivered over `control`.
	control     <-chan controlSignal
	stepStop    bool                   // 步骤后停止: only dispatch the frozen batch
	sessionStop bool                   // 会话后停止: keep inherited turns, hold new AI 提供商 sessions
	stopReason  string                 // reason recorded on graceful/hard stop
	batchSeq    int                    // monotonically increasing ready-batch id source
	curBatch    *model.GraphReadyBatch // the open ready batch (step-stop boundary)

	activeLoops map[string]*scopeRun // active loop scopes by loop-instance-key string

	// Node hooks (§ 节点 Hook). hookWG tracks in-flight async hook goroutines so
	// runGraph can join them before the run goroutine exits (no leaked hooks).
	// endHookFired records main-graph End instance keys whose hook already fired,
	// keyed by instance-key string. End nodes record NO instance, so decide()'s
	// succeeded/skipped idempotence guard cannot protect them — without this an
	// End hook would re-fire every resume (resume re-decides the reached frontier,
	// including main-graph ends). seedResume pre-marks already-reached ends here.
	hookWG       sync.WaitGroup
	endHookFired map[string]bool
}

const (
	defaultGraphInstanceLimit     = 100000
	defaultGraphSnapshotByteLimit = int64(1 << 30)
)

// runGraph is the DAG scheduler entry point, launched as a goroutine by
// StartRun (resume=false) or ResumeRun/ContinueRun (resume=true). The caller has
// already installed handle before launching, closing the start/stop race. It
// drives the run to a terminal state and persists every state transition.
func (s *serviceImpl) runGraph(ctx context.Context, runID string, runner Runner, jobs JobStateSink, resume bool, handle *runControl) {
	var buf *graphEventBuffer
	defer func() {
		// completeControl closes handle.done. Every scheduler-owned write, Job
		// update, and hook emission must therefore happen before this point.
		s.completeControl(runID, handle, buf)
	}()
	run, err := s.runRepo.GetRun(ctx, runID)
	if err != nil {
		logger.Errorf(ctx, "[graph] load run failed: runId=%s err=%v", runID, err)
		return
	}

	// In-memory SSE event buffer for this run. Streaming AI Provider events publish
	// here only; structural events publish here and persist. On resume the run
	// may reuse a buffer left terminal by a prior run in this process — flip GC
	// back on so it doesn't stay frozen. MarkTerminal on exit keeps the tail
	// available for late refreshes (the buffer is freed only on DeleteRun).
	buf = s.eventBuffer(runID)
	if resume {
		buf.ResumeGC()
	}

	cfg := effectiveConfig(run)
	if timeout := jobTimeout(cfg.RunConfig); timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	sc := &scheduler{
		svc:          s,
		run:          run,
		runner:       runner,
		jobs:         jobs,
		cfg:          cfg,
		disabled:     disabledNameSet(cfg.DisabledVars),
		nodesByID:    map[string]model.GraphNode{},
		outEdges:     map[string][]model.GraphEdge{},
		inDegree:     map[string]int{},
		loopEntry:    map[string]string{},
		inRemaining:  map[string]int{},
		anyActive:    map[string]bool{},
		contribs:     map[string][]UpstreamSnapshot{},
		writersByKey: map[string]map[string]string{},
		instances:    map[string]model.GraphInstanceState{},
		edges:        map[string]model.GraphEdgeState{},
		varsByKey:    map[string]map[string]string{},
		control:      handle.controlCh,
		activeLoops:  map[string]*scopeRun{},
		endHookFired: map[string]bool{},
	}
	sc.mainScope = &scopeRun{container: "", prefix: nil}
	sc.index()
	logger.Infof(ctx, "[graph] scheduler starting: runId=%s jobId=%s resume=%v nodes=%d edges=%d concurrency=%d jobTimeout=%s",
		run.ID, run.JobID, resume, len(sc.cfg.Nodes), len(sc.cfg.Edges),
		concurrencyLimit(sc.cfg.RunConfig.ConcurrencyLimit), jobTimeout(sc.cfg.RunConfig))
	sc.loop(ctx, resume)
	// Join any in-flight node hooks before completing the run control. Hook result
	// events persist from the hook goroutines, so handle.done must remain open
	// until this wait finishes. Placed here in runGraph so it covers every loop()
	// exit path.
	sc.hookWG.Wait()
}

// index builds adjacency, static in-edge counts and each loop's subgraph entry.
// Only intra-scope edges (matching ParentID) participate, mirroring the
// validator.
func (sc *scheduler) index() {
	sc.nodesByID = map[string]model.GraphNode{}
	sc.outEdges = map[string][]model.GraphEdge{}
	sc.inDegree = map[string]int{}
	sc.loopEntry = map[string]string{}
	for _, n := range sc.cfg.Nodes {
		sc.nodesByID[n.ID] = n
	}
	for _, e := range sc.cfg.Edges {
		src, srcOK := sc.nodesByID[e.SourceNodeID]
		dst, dstOK := sc.nodesByID[e.TargetNodeID]
		if !srcOK || !dstOK || src.ParentID != dst.ParentID {
			continue
		}
		sc.outEdges[e.SourceNodeID] = append(sc.outEdges[e.SourceNodeID], e)
		sc.inDegree[e.TargetNodeID]++
	}
	// Each loop container's subgraph entry is its loop-scoped start node (the
	// entry marker on the container's border). The validator guarantees exactly
	// one start per container. Iteration seeding resolves this start's out-edges,
	// mirroring how seedFresh seeds the main-graph start nodes.
	for _, n := range sc.cfg.Nodes {
		if n.ParentID != "" && n.Type == model.GraphNodeTypeStart {
			sc.loopEntry[n.ParentID] = n.ID
		}
	}
}

func (sc *scheduler) applyVersionUpdate(ctx context.Context, sig controlSignal) {
	result := versionUpdateResult{}
	if sig.versionReq == nil {
		result.err = fmt.Errorf("request is required")
		sc.sendVersionUpdateResult(sig, result)
		return
	}
	logger.Infof(ctx, "[graph] applying run version update: runId=%s currentVersion=%d reason=%q", sc.run.ID, sc.run.CurrentVersion, sig.versionReq.Reason)
	updated, err := sc.svc.appendRunVersion(ctx, sc.run, sig.versionReq, sig.versionRunner, sc.instances)
	if err != nil {
		logger.Errorf(ctx, "[graph] run version update failed: runId=%s currentVersion=%d err=%v", sc.run.ID, sc.run.CurrentVersion, err)
		result.err = err
		sc.sendVersionUpdateResult(sig, result)
		return
	}
	sc.run = updated
	sc.cfg = effectiveConfig(sc.run)
	sc.disabled = disabledNameSet(sc.cfg.DisabledVars)
	sc.index()
	sc.refreshActiveLoopsAfterVersion()
	sc.persist(ctx)
	sc.svc.appendEvent(ctx, sc.run.ID, model.GraphEventTypeLog, nil, "", "",
		fmt.Sprintf("graph run version updated: version=%d", sc.run.CurrentVersion), nil)
	logger.Infof(ctx, "[graph] run version updated: runId=%s version=%d ready=%d", sc.run.ID, sc.run.CurrentVersion, len(sc.ready))
	result.run = cloneGraphRun(sc.run)
	sc.sendVersionUpdateResult(sig, result)
}

func (sc *scheduler) sendVersionUpdateResult(sig controlSignal, result versionUpdateResult) {
	if sig.versionResp == nil {
		return
	}
	select {
	case sig.versionResp <- result:
	default:
	}
}

func (sc *scheduler) overlayCurrentInitialVariables(visible map[string]string, writers map[string]string) map[string]string {
	next := cloneStringMap(visible)
	if next == nil {
		next = map[string]string{}
	}
	for k := range next {
		if k == lastAssistantKey {
			continue
		}
		if writers[k] == "" {
			delete(next, k)
		}
	}
	for k, v := range sc.cfg.Variables {
		if writers[k] == "" {
			next[k] = v
		}
	}
	return next
}

func initialVariableWriters(variables map[string]string) map[string]string {
	writers := make(map[string]string, len(variables))
	for k := range variables {
		writers[k] = ""
	}
	return writers
}

func inferWritersFromState(st model.GraphInstanceState, fallback map[string]string) map[string]string {
	if len(st.VariableWriters) > 0 {
		return cloneStringMap(st.VariableWriters)
	}
	writers := cloneStringMap(fallback)
	if writers == nil {
		writers = map[string]string{}
	}
	for k := range st.OutputVariables {
		writers[k] = st.NodeID
	}
	return writers
}

// refreshActiveLoopsAfterVersion re-points every active loop scope at its node
// in the just-applied config so a mid-run FixedCount edit takes effect at the
// next round boundary (finishIteration reads loop.loopNode.Config.FixedCount).
// The loop captured loopNode by value at startLoop, so index() rebuilding
// nodesByID alone does not reach the live scopes. activeLoops is keyed per
// instance, so nested / concurrent instances of the same container are each
// refreshed. The progress denominator was seeded with the old FixedCount, so we
// also reclaim/extend the not-yet-run rounds: only FixedCount is editable on a
// loop container (validateVersionEdit), so the per-round business count is
// unchanged and the delta is purely the change in remaining rounds.
func (sc *scheduler) refreshActiveLoopsAfterVersion() {
	for _, loop := range sc.activeLoops {
		nn, ok := sc.nodesByID[loop.container]
		if !ok {
			continue
		}
		oldRemaining := max(0, loopMaxRounds(sc.cfg.RunConfig, loop.loopNode)-loop.roundsRun)
		newRemaining := max(0, loopMaxRounds(sc.cfg.RunConfig, nn)-loop.roundsRun)
		loop.loopNode = nn
		loop.maxIters = effectiveLoopMaxIters(sc.cfg.RunConfig, nn)
		if delta := (newRemaining - oldRemaining) * sc.loopSubgraphBusinessCount(loop.container); delta != 0 {
			sc.denomAdjust(delta)
		}
	}
}

func (sc *scheduler) loop(ctx context.Context, resume bool) {
	startedAt := time.Now().UnixMilli()
	if resume && sc.run.StartedAt > 0 {
		startedAt = sc.run.StartedAt
	}
	sc.run.Status = model.GraphRunStatusRunning
	sc.run.StartedAt = startedAt
	sc.run.FinishedAt = 0
	sc.run.UpdatedAt = time.Now()
	_ = sc.svc.runRepo.SaveRun(ctx, sc.run)
	if sc.jobs != nil {
		_ = sc.jobs.SetGraphRunState(ctx, sc.run.JobID, sc.run.ID, model.JobStatusRunning, model.GraphRunStatusRunning, startedAt, 0, "")
	}
	logger.Infof(ctx, "[graph] run started: runId=%s jobId=%s resume=%v startedAt=%d total=%d",
		sc.run.ID, sc.run.JobID, resume, startedAt, sc.run.Progress.TotalCount)

	if resume {
		if err := sc.seedResume(ctx); err != nil {
			sc.failRunSched(ctx, err)
			return
		}
	} else {
		sc.seedFresh(ctx)
	}
	if sc.failed {
		// Seed failed (e.g. resume rebuild error). Snapshot the live loop scopes
		// before persisting so a subsequent resume can continue in-flight loops
		// from their current round rather than wholesale re-running them.
		sc.snapshotLoopState()
		sc.interruptRunning(ctx, "cancelled after graph run failure")
		sc.persist(ctx)
		return
	}

	// Worker pool: a counting semaphore enforces the global concurrency bound;
	// completions stream back over resultCh and are processed by this goroutine
	// alone, keeping all state mutation single-writer.
	limit := concurrencyLimit(sc.cfg.RunConfig.ConcurrencyLimit)
	sem := make(chan struct{}, limit)
	resultCh := make(chan nodeResult, limit)
	// sessionCh carries workers' early "session opened" signals (eager session
	// visibility). Buffered like resultCh; workers send non-blocking, with each
	// completion result retaining the session id as a shutdown-drain fallback.
	sessionCh := make(chan sessionOpened, limit)
	inFlight := 0
	workerCtx, cancelWorkers := context.WithCancel(ctx)
	defer cancelWorkers()

	applyControl := func(sig controlSignal) bool {
		switch sig.kind {
		case ctrlHardStop:
			logger.Warnf(ctx, "[graph] hard stop requested: runId=%s reason=%s inFlight=%d ready=%d", sc.run.ID, sig.reason, inFlight, len(sc.ready))
			cancelWorkers()
			sc.stopReason = orDefault(sig.reason, "hard stopped")
			sc.interruptRunning(ctx, sc.stopReason)
			sc.drain(ctx, resultCh, sessionCh, &inFlight)
			sc.finishStopped(ctx)
			return true
		case ctrlUpdateVersion:
			sc.applyVersionUpdate(ctx, sig)
		case ctrlCancelStop:
			sc.cancelGracefulSignal(ctx, sig)
		default:
			sc.applyGracefulSignal(ctx, sig)
		}
		return false
	}

	for {
		if sc.failed {
			cancelWorkers()
			sc.snapshotLoopState()
			sc.interruptRunning(ctx, "cancelled after graph run failure")
			sc.drain(ctx, resultCh, sessionCh, &inFlight)
			sc.persist(ctx)
			return
		}
		if ctx.Err() != nil {
			cancelWorkers()
			sc.drain(ctx, resultCh, sessionCh, &inFlight)
			sc.finishForContextError(context.Background(), ctx.Err())
			return
		}
		// Apply controls already accepted by the service before starting another
		// node. A completion and a stop request can arrive together.
	drainControls:
		for {
			select {
			case sig := <-sc.control:
				if applyControl(sig) {
					return
				}
				if sc.failed {
					break drainControls
				}
			default:
				break drainControls
			}
		}
		if sc.failed {
			continue
		}
		// Dispatch as many dispatchable ready instances as free semaphore slots
		// allow without blocking the loop (so completions can always free slots).
		// A held new-session node must not block another branch's inherited turn.
		for {
			readyIndex := sc.nextDispatchableIndex()
			if readyIndex < 0 {
				break
			}
			select {
			case sem <- struct{}{}:
				item := sc.ready[readyIndex]
				if readyIndex == 0 {
					sc.ready = sc.ready[1:]
				} else {
					copy(sc.ready[readyIndex:], sc.ready[readyIndex+1:])
					sc.ready[len(sc.ready)-1] = readyItem{}
					sc.ready = sc.ready[:len(sc.ready)-1]
				}
				inFlight++
				logger.Infof(ctx, "[graph] dispatch node: runId=%s nodeId=%s type=%s key=%s version=%d inFlight=%d ready=%d limit=%d timeout=%s",
					sc.run.ID, item.node.ID, item.node.Type, instanceKeyString(item.key), item.run.CurrentVersion,
					inFlight, len(sc.ready), limit, effectiveNodeTimeout(item.runConfig, item.node))
				go func(it readyItem) {
					nodeCtx, nodeCancel := contextWithNodeTimeout(workerCtx, it.runConfig, it.node)
					// notify announces the node's session as soon as it is opened,
					// before the AI Provider replies. Non-blocking: a drop (channel full /
					// scheduler already draining) only forfeits early visibility, and
					// the session still surfaces at completion via handleResult.
					notify := func(sid string) {
						select {
						case sessionCh <- sessionOpened{key: it.key, sessionID: sid}:
						default:
						}
					}
					outcome, execErr := sc.svc.executeNode(nodeCtx, it.run, it.node, it.key, it.visible, it.disabled, sc.runner, it.inflowSession, it.loopVars, notify)
					if workerCtx.Err() == nil && errors.Is(nodeCtx.Err(), context.DeadlineExceeded) {
						execErr = nodeTimeoutErr(it.node, effectiveNodeTimeout(it.runConfig, it.node), execErr)
					}
					nodeCancel()
					resultCh <- nodeResult{node: it.node, outEdges: it.outEdges, key: it.key, scope: it.scope, visible: it.visible, writers: it.writers, inflowSession: it.inflowSession, outcome: outcome, err: execErr}
				}(item)
			default:
				goto wait
			}
		}
	wait:
		if inFlight == 0 && !sc.hasDispatchable() {
			// A graceful stop settles once its held frontier is reached. A session
			// stop without another new-session node can complete naturally;
			// if a clarify node parked the run waiting for human input, settle into
			// the awaitingInput terminal; otherwise the run reached its natural end.
			//
			// awaitingInput takes priority over endReached: a parked clarify holds
			// unresolved out-edges, so its downstream is still pending behind the
			// human discussion even if a parallel branch already reached an end —
			// the run is not actually complete until the user clicks「讨论完成」and the
			// continue path finalizes the clarify and runs its downstream.
			if sc.stepStop || (sc.sessionStop && len(sc.ready) > 0) {
				sc.finishGraceful(ctx)
				return
			}
			if sc.awaitingInput {
				sc.finishAwaiting(ctx)
				return
			}
			break
		}
		select {
		case res := <-resultCh:
			<-sem
			inFlight--
			logger.Infof(ctx, "[graph] worker result received: runId=%s nodeId=%s key=%s err=%v inFlight=%d ready=%d",
				sc.run.ID, res.node.ID, instanceKeyString(res.key), res.err != nil, inFlight, len(sc.ready))
			sc.handleResult(ctx, res)
		case so := <-sessionCh:
			// A worker opened its AI Provider session; surface it now (eager session
			// visibility). Does not touch the semaphore / inFlight — the worker is
			// still running and will report completion over resultCh.
			sc.handleSessionOpened(ctx, so)
		case sig := <-sc.control:
			if applyControl(sig) {
				return
			}
		case <-ctx.Done():
			cancelWorkers()
			sc.drain(ctx, resultCh, sessionCh, &inFlight)
			sc.finishForContextError(context.Background(), ctx.Err())
			return
		}
	}

	if !sc.endReached {
		sc.failRunSched(ctx, fmt.Errorf("无终点到达"))
		return
	}
	finishedAt := time.Now().UnixMilli()
	sc.run.Status = model.GraphRunStatusCompleted
	sc.run.FinishedAt = finishedAt
	sc.run.UpdatedAt = time.Now()
	updateRunProgress(sc.run, sc.instances)
	sc.persist(ctx)
	sc.svc.appendEvent(ctx, sc.run.ID, model.GraphEventTypeProgressUpdated, nil, "", "", "run completed", nil)
	logger.Infof(ctx, "[graph] run completed: runId=%s jobId=%s completed=%d skipped=%d failed=%d total=%d durationMs=%d",
		sc.run.ID, sc.run.JobID, sc.run.Progress.CompletedCount, sc.run.Progress.SkippedCount,
		sc.run.Progress.FailedCount, sc.run.Progress.TotalCount, finishedAt-sc.run.StartedAt)
	if sc.jobs != nil {
		_ = sc.jobs.SetGraphRunState(ctx, sc.run.JobID, sc.run.ID, model.JobStatusCompleted, model.GraphRunStatusCompleted, sc.run.StartedAt, finishedAt, "")
	}
}

// drain waits for every in-flight worker to report back, so no goroutine leaks
// after cancellation short-circuits the loop. A worker may durably create an
// AI Provider session after the scheduler has entered this path, so keep consuming
// sessionOpened notifications while waiting. Each result is also a fallback for
// a non-blocking notification that was dropped because sessionCh was full.
func (sc *scheduler) drain(ctx context.Context, resultCh <-chan nodeResult, sessionCh <-chan sessionOpened, inFlight *int) {
	// Job cleanup must retain sessions that finish opening after the run context
	// is canceled (for example on timeout). Preserve values but remove the cancel
	// signal for these bounded, scheduler-owned final writes.
	drainCtx := context.WithoutCancel(ctx)
	for *inFlight > 0 {
		select {
		case so := <-sessionCh:
			sc.handleSessionOpened(drainCtx, so)
		case res := <-resultCh:
			(*inFlight)--
			state := sc.instances[instanceKeyString(res.key)]
			finishedAt := state.FinishedAt
			durationMs := state.DurationMs
			if finishedAt <= 0 {
				finishedAt = time.Now().UnixMilli()
				durationMs = finishedAt - state.StartedAt
				if durationMs < 0 {
					durationMs = 0
				}
			}
			// A result is consumed by either the main loop (handleResult) or this
			// shutdown drain, never both. Record cancelled/timed-out siblings here
			// with the same dispatch-stable key used by the normal path.
			sc.svc.recordUsageSnapshot(sc.run, res.key, state.StartedAt, res.outcome, finishedAt, durationMs)
			if isAIProvider(res.node.Type) {
				sessionID := firstNonEmpty(res.outcome.sessionID, res.inflowSession)
				sc.whitelistAIProviderSession(drainCtx, sessionID)
			}
		}
	}

	// The final result can win select even though its worker enqueued a session
	// notification first (the channels are independent). Once all results have
	// arrived no worker can send again, so empty the remaining finite buffer.
	for {
		select {
		case so := <-sessionCh:
			sc.handleSessionOpened(drainCtx, so)
		default:
			return
		}
	}
}

func (sc *scheduler) interruptRunning(ctx context.Context, reason string) {
	now := time.Now().UnixMilli()
	for key, state := range sc.instances {
		if state.Status != model.GraphInstanceStatusRunning {
			continue
		}
		state.Status = model.GraphInstanceStatusInterrupted
		state.FinishedAt = now
		state.DurationMs = now - state.StartedAt
		if state.DurationMs < 0 {
			state.DurationMs = 0
		}
		state.BlockedReason = reason
		sc.instances[key] = state
		logger.Warnf(ctx, "[graph] interrupt running instance: runId=%s nodeId=%s key=%s reason=%s",
			sc.run.ID, state.NodeID, key, reason)
		sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceFailed, state.Key, state.NodeID, reason, nil)
	}
	updateRunProgress(sc.run, sc.instances)
}

// handleSessionOpened applies a worker's early session-open signal on the
// scheduler goroutine (sole writer of sc.instances): it sets the instance's
// DisplaySessionID so the UI lists the node's session — and its just-persisted
// user message — the moment the AI Provider starts, instead of only after it replies
// (mirroring how Shell nodes surface their session at enqueue). It then persists
// and re-publishes InstanceStarted, which the frontend already treats as a
// reconcile trigger.
//
// Attaching to the Job whitelist is safe and necessary even if cancellation has
// already made the instance terminal. The instance mutation itself remains
// guarded: a late signal must never turn an interrupted/failed/completed state
// back into a live one or otherwise rewrite its terminal snapshot.
func (sc *scheduler) handleSessionOpened(ctx context.Context, so sessionOpened) {
	if so.sessionID == "" {
		return
	}
	sc.whitelistAIProviderSession(ctx, so.sessionID)

	keyStr := instanceKeyString(so.key)
	state, ok := sc.instances[keyStr]
	if !ok || state.Status != model.GraphInstanceStatusRunning || state.DisplaySessionID != "" {
		return
	}
	state.DisplaySessionID = so.sessionID
	sc.instances[keyStr] = state
	updateRunProgress(sc.run, sc.instances)
	sc.persist(ctx)
	sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceStarted, so.key, state.NodeID, "session opened", nil)
	logger.Infof(ctx, "[graph] node session opened: runId=%s nodeId=%s key=%s sessionId=%s",
		sc.run.ID, state.NodeID, keyStr, so.sessionID)
}

// whitelistAIProviderSession records an AI Provider node's session on the job's
// GraphSessionIDs whitelist so a user can keep chatting in it after the run
// stops (backend/services/job AttachGraphSession is idempotent & de-duplicated). Called
// at the three points an AI Provider session surfaces — eager open, success and
// failure — because the eager `notify` can be dropped when the channel is full.
// Best-effort: a failure only forfeits the post-stop chat affordance for that
// session and must never abort the run. Shell display sessions are excluded —
// they are display-only, not a real AI Provider conversation.
func (sc *scheduler) whitelistAIProviderSession(ctx context.Context, sessionID string) {
	if sessionID == "" || sc.jobs == nil {
		return
	}
	if err := sc.jobs.AttachGraphSession(ctx, sc.run.JobID, sessionID); err != nil {
		logger.Warnf(ctx, "[graph] attach graph session failed: runId=%s jobId=%s sessionId=%s err=%v",
			sc.run.ID, sc.run.JobID, sessionID, err)
	}
}

// fireHook launches a node hook (§ 节点 Hook) asynchronously. It snapshots every
// input on the scheduler goroutine — cloning the visible map and reading the job
// title via the sink — BEFORE spawning, so the hook goroutine never touches
// scheduler-owned state (preserving the single-writer invariant on sc.* maps).
// Lifetime is tied to the run via hookWG, joined in runGraph. A blank script is
// a no-op. The hook itself is pure side-effect: see backend/pkg/shellhook.
func (sc *scheduler) fireHook(ctx context.Context, node model.GraphNode, key model.GraphInstanceKey, visible map[string]string, output, script, source string) {
	if strings.TrimSpace(script) == "" {
		return
	}
	title := ""
	if sc.jobs != nil {
		title = sc.jobs.JobTitle(ctx, sc.run.JobID)
	}
	req := shellhook.Request{
		Script:   script,
		Workdir:  effectiveConfig(sc.run).Workdir,
		Vars:     cloneStringMap(visible),
		Disabled: cloneStringSet(sc.disabled),
		Context: map[string]string{
			"QUARTET_HOOK_SOURCE":    source,
			"QUARTET_JOB_TITLE":      title,
			"QUARTET_JOB_ID":         sc.run.JobID,
			"QUARTET_RUN_ID":         sc.run.ID,
			"QUARTET_NODE_ID":        node.ID,
			"QUARTET_NODE_TITLE":     node.Title,
			"QUARTET_NODE_TYPE":      string(node.Type),
			"QUARTET_LAST_ASSISTANT": output,
		},
		LogFields: fmt.Sprintf("source=%s runId=%s nodeId=%s nodeType=%s", source, sc.run.ID, node.ID, node.Type),
	}
	// Detach the hook's logging context from the scheduler/run context so a
	// run-level cancel does not abort a side-effect of an already-succeeded node;
	// shellhook.Run applies its own timeout. (Cancellation is what we strip — the
	// values carried for log correlation are kept.)
	logCtx := context.WithoutCancel(ctx)
	// Build the result-emit closure on the scheduler goroutine but capture only
	// value copies (svc + run id + node identity + key + source) — never sc or the
	// node struct — so the detached goroutine's call to appendHookEvent stays off
	// scheduler-owned state. appendHookEvent itself routes through the thread-safe
	// event sink (per-run mutex + mutex-guarded buffer), so emitting an event from
	// the hook goroutine does not violate the single-writer invariant.
	svc := sc.svc
	runID := sc.run.ID
	nodeID := node.ID
	nodeTitle := node.Title
	nodeType := string(node.Type)
	keyCopy := key
	req.Emit = func(out shellhook.Outcome) {
		svc.appendHookEvent(logCtx, runID, keyCopy, nodeID, nodeTitle, nodeType, source, out)
	}
	sc.hookWG.Add(1)
	go func() {
		defer sc.hookWG.Done()
		shellhook.Run(logCtx, req)
	}()
}

// resolveEndHook resolves which script (if any) an End node's hook should run,
// per its EndHookMode: "off" never runs; "custom" runs the node's own
// HookScript; "default" (or empty) runs the global settings script. run is false
// when the resolved script is empty or hooks are disabled.
func (sc *scheduler) resolveEndHook(node model.GraphNode) (script string, run bool) {
	switch node.Config.EndHookMode {
	case model.GraphEndHookModeOff:
		return "", false
	case model.GraphEndHookModeCustom:
		s := node.Config.HookScript
		return s, strings.TrimSpace(s) != ""
	default: // GraphEndHookModeDefault or empty → global default script
		if sc.svc.endHookScriptFn == nil {
			return "", false
		}
		s := sc.svc.endHookScriptFn()
		return s, strings.TrimSpace(s) != ""
	}
}

// handleResult processes one worker completion. On success it records the
// instance, applies Shell control signals (STOP_WORKFLOW / STOP_LOOP), merges
// produced outputs into a downstream snapshot and activates the node's out-edges
// (multiple out-edges = parallel fan-out), then advances the owning scope. On
// failure it fails the whole run.
func (sc *scheduler) handleResult(ctx context.Context, res nodeResult) {
	node := res.node
	scope := res.scope
	key := res.key
	keyStr := instanceKeyString(key)
	state := sc.instances[keyStr]
	finishedAt := time.Now().UnixMilli()
	state.FinishedAt = finishedAt
	state.DurationMs = finishedAt - state.StartedAt
	if state.DurationMs < 0 {
		state.DurationMs = 0
	}
	sc.svc.recordUsageSnapshot(sc.run, key, state.StartedAt, res.outcome, finishedAt, state.DurationMs)

	if res.err != nil {
		logger.Errorf(ctx, "[graph] node failed: runId=%s nodeId=%s key=%s durationMs=%d err=%v",
			sc.run.ID, node.ID, keyStr, state.DurationMs, res.err)
		sc.failInstance(ctx, &state, key, node, res.err, finishedAt, res.inflowSession, res.outcome)
		return
	}
	// STOP_LOOP outside a loop container is a no-op: there is no loop to break,
	// so the signal is dropped and the node proceeds normally. (Inside a loop it
	// is applied below at the round boundary.) This lets a Loop-authored script
	// that calls quartet_break run unchanged as a main-graph Shell node.
	if res.outcome.stopLoop && scope.container == "" {
		logger.Infof(ctx, "[graph] STOP_LOOP outside loop ignored: runId=%s nodeId=%s key=%s", sc.run.ID, node.ID, keyStr)
		res.outcome.stopLoop = false
	}

	produced := res.outcome.produced
	if produced == nil {
		produced = map[string]string{}
	}
	visibleAfter := cloneStringMap(res.visible)
	for k, v := range produced {
		visibleAfter[k] = v
	}
	visibleAfter[lastAssistantKey] = res.outcome.output
	writersAfter := cloneStringMap(res.writers)
	if writersAfter == nil {
		writersAfter = map[string]string{}
	}
	for k := range produced {
		writersAfter[k] = node.ID
	}
	writersAfter[lastAssistantKey] = node.ID
	if node.Config.LastAssistantAlias != "" {
		visibleAfter[node.Config.LastAssistantAlias] = res.outcome.output
		produced[node.Config.LastAssistantAlias] = res.outcome.output
		writersAfter[node.Config.LastAssistantAlias] = node.ID
	}
	// Outflow session (§3 会话血缘): an AI 提供商 node carries the session it created
	// or forked; any other node passes the inflow session through unchanged so it
	// keeps flowing to downstream AI Providers.
	outflowSession := res.inflowSession
	if res.outcome.sessionID != "" {
		outflowSession = res.outcome.sessionID
	}
	state.Status = model.GraphInstanceStatusSucceeded
	state.VisibleVariables = visibleAfter
	state.OutputVariables = cloneStringMap(produced)
	state.VariableWriters = cloneStringMap(writersAfter)
	state.SessionID = outflowSession
	// DisplaySessionID is the session the UI lists/opens for this instance. A
	// Shell node keeps the display session minted at enqueue time (already on
	// state.DisplaySessionID); its output is now appended via FinishShellSession.
	// AI Provider and other nodes show their outflow session. Kept distinct from
	// SessionID so a Shell display session never becomes a §3 lineage parent.
	if node.Type == model.GraphNodeTypeShell {
		if state.DisplaySessionID != "" {
			if recorder, ok := sc.runner.(ShellSessionRecorder); ok {
				output := shellSessionOutput(res.outcome.output, res.outcome.stderr)
				if err := recorder.FinishShellSession(ctx, sc.run.JobID, state.DisplaySessionID, output, res.outcome.startedAt, res.outcome.finishedAt); err != nil {
					logger.Warnf(ctx, "[graph] finish shell session failed: runId=%s nodeId=%s sessionId=%s err=%v", sc.run.ID, node.ID, state.DisplaySessionID, err)
				}
			}
		}
	} else {
		state.DisplaySessionID = outflowSession
	}
	sc.instances[keyStr] = state
	sc.varsByKey[keyStr] = cloneStringMap(visibleAfter)
	sc.writersByKey[keyStr] = cloneStringMap(writersAfter)
	if node.Type != model.GraphNodeTypeShell {
		sc.whitelistAIProviderSession(ctx, outflowSession)
	}
	sc.recordSessionLineage(key, node, res.inflowSession, res.outcome.sessionID)
	updateRunProgress(sc.run, sc.instances)
	if sc.checkRunLimits(ctx) {
		return
	}
	sc.persist(ctx)
	sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceCompleted, key, node.ID, "instance completed", nil)
	logger.Infof(ctx, "[graph] node completed: runId=%s nodeId=%s key=%s type=%s durationMs=%d outputVars=%d sessionId=%s",
		sc.run.ID, node.ID, keyStr, node.Type, state.DurationMs, len(produced), outflowSession)
	for range produced {
		sc.appendInstanceEvent(ctx, model.GraphEventTypeVariableWritten, key, node.ID, "variable written", nil)
	}
	for name := range produced {
		logger.Infof(ctx, "[graph] variable written: runId=%s nodeId=%s key=%s variable=%s", sc.run.ID, node.ID, keyStr, name)
	}

	// Prompt node hook (§ 节点 Hook): fire the configured side-effect script now
	// that the instance is recorded succeeded and persisted. Async + best-effort
	// (never affects node status or the run). Only Prompt nodes; a blank script
	// is a no-op inside fireHook. Resume-safe: a succeeded prompt is skipped by
	// decide()'s idempotence guard, so handleResult never re-runs for it.
	if node.Type == model.GraphNodeTypePrompt && node.Config.HookScript != "" {
		sc.fireHook(ctx, node, key, visibleAfter, res.outcome.output, node.Config.HookScript, "prompt")
	}

	// Clarify node parking (§ 交互澄清结点): the node ran its turn (draft plan +
	// open session) but the run must now wait for the user to discuss in its
	// session before proceeding. Re-mark the instance awaitingInput, DO NOT
	// resolve its out-edges (they are held so the DAG stops here), and flag the
	// run so it settles into GraphRunStatusAwaitingInput once the dispatchable
	// frontier drains. The session is whitelisted above so the Chat append path
	// accepts the user's discussion turns while the run is parked. The held edges
	// are resolved later by ContinueRun via the resume frontier rebuild.
	if node.Type == model.GraphNodeTypeClarify {
		state.Status = model.GraphInstanceStatusAwaitingInput
		state.BlockedReason = "awaiting user input"
		sc.instances[keyStr] = state
		sc.awaitingInput = true
		updateRunProgress(sc.run, sc.instances)
		sc.persist(ctx)
		sc.appendInstanceEvent(ctx, model.GraphEventTypeProgressUpdated, key, node.ID, "awaiting user input", nil)
		logger.Infof(ctx, "[graph] clarify node awaiting input: runId=%s nodeId=%s key=%s sessionId=%s", sc.run.ID, node.ID, keyStr, outflowSession)
		scope.live--
		sc.onScopeQuiesced(ctx, scope)
		return
	}

	// STOP_WORKFLOW: the run ends with early success. Stop dispatching, treat the
	// terminus as reached, and do not activate this node's out-edges.
	if res.outcome.stopWorkflow {
		logger.Infof(ctx, "[graph] STOP_WORKFLOW received: runId=%s nodeId=%s key=%s", sc.run.ID, node.ID, keyStr)
		sc.stopScheduling = true
		sc.endReached = true
		sc.ready = nil
		scope.live--
		return
	}

	contrib := UpstreamSnapshot{NodeID: node.ID, Variables: visibleAfter, Writers: writersAfter, LastAssistantMsg: res.outcome.output, SessionID: outflowSession}
	if res.outcome.stopLoop {
		// STOP_LOOP inside a loop: end the current container at the round
		// boundary. Prune this node's out-edges (do not continue downstream this
		// round) and flag the scope so finishIteration finishes the loop.
		scope.stopLoopRequested = true
		logger.Infof(ctx, "[graph] STOP_LOOP received: runId=%s nodeId=%s key=%s loop=%s", sc.run.ID, node.ID, keyStr, scope.container)
		for _, e := range sc.outEdges[node.ID] {
			sc.resolveEdge(ctx, scope, e, false, UpstreamSnapshot{})
			if sc.failed {
				return
			}
		}
	} else if !sc.stopScheduling {
		for _, e := range res.outEdges {
			sc.resolveEdge(ctx, scope, e, true, contrib)
			if sc.failed {
				return
			}
		}
	}
	scope.live--
	sc.onScopeQuiesced(ctx, scope)
}

// failInstance records an instance failure with full context and fails the run.
// It also records the failed instance's session (mirroring the success path's
// display-session logic) so a failed AI Provider/Shell node still surfaces in the UI
// session sidebar. Without this, a failed node's session id is dropped and the
// frontend skips it entirely — the user can't open the session to inspect why
// it failed (e.g. an output-protocol error whose evidence IS the model's raw
// output).
func (sc *scheduler) failInstance(ctx context.Context, state *model.GraphInstanceState, key model.GraphInstanceKey, node model.GraphNode, err error, finishedAt int64, inflowSession string, outcome nodeOutcome) {
	rerr := runtimeError(sc.run.ID, key, node, err)
	state.Status = model.GraphInstanceStatusFailed
	state.Error = rerr
	// Record the session this instance ran against (§3 会话血缘): an AI 提供商 node
	// carries its own created/forked session in outcome.sessionID; otherwise the
	// inflow session passes through.
	outflowSession := inflowSession
	if outcome.sessionID != "" {
		outflowSession = outcome.sessionID
	}
	state.SessionID = outflowSession
	state.VariableWriters = cloneStringMap(sc.writersByKey[instanceKeyString(key)])
	// A Shell node keeps the display session minted at enqueue time
	// (state.DisplaySessionID); append whatever output it produced before failing
	// so the user can open the session and inspect it. Best-effort. Other nodes
	// surface their outflow session.
	if node.Type == model.GraphNodeTypeShell {
		if state.DisplaySessionID != "" {
			if recorder, ok := sc.runner.(ShellSessionRecorder); ok {
				output := shellSessionOutput(outcome.output, outcome.stderr)
				if ferr := recorder.FinishShellSession(ctx, sc.run.JobID, state.DisplaySessionID, output, outcome.startedAt, finishedAt); ferr != nil {
					logger.Warnf(ctx, "[graph] finish failed shell session failed: runId=%s nodeId=%s sessionId=%s err=%v", sc.run.ID, node.ID, state.DisplaySessionID, ferr)
				}
			}
		}
	} else {
		state.DisplaySessionID = outflowSession
	}
	sc.instances[instanceKeyString(key)] = *state
	if node.Type != model.GraphNodeTypeShell {
		sc.whitelistAIProviderSession(ctx, outflowSession)
	}
	sc.run.LastError = rerr
	updateRunProgress(sc.run, sc.instances)
	sc.run.Progress.LastError = rerr.Message
	sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceFailed, key, node.ID, err.Error(), rerr)
	sc.markFailed(ctx, finishedAt)
}

// recordSessionLineage records a succeeded instance's session lineage into the
// run's resume state (§3 会话血缘 / §4 resume), keyed by instance-key string.
// Only AI Provider-class nodes establish a session of their own (outflow != ""); for
// passthrough nodes (Shell/If-Else) nothing is recorded — their outflow is just
// the inherited inflow. An `inherit` AI Provider reuses its inflow session, so its
// recorded outflow == inflow (ParentSessionID == SessionID), which self-documents
// the reuse. The lineage is a forensic record; resume re-derives inflow from
// surviving upstream instances rather than reading it back.
func (sc *scheduler) recordSessionLineage(key model.GraphInstanceKey, node model.GraphNode, inflowSession, outflowSession string) {
	if outflowSession == "" {
		return
	}
	if sc.run.Resume == nil {
		sc.run.Resume = &model.GraphResumeState{}
	}
	if sc.run.Resume.SessionLineageByKey == nil {
		sc.run.Resume.SessionLineageByKey = map[string]model.GraphSessionLineage{}
	}
	lineage := model.GraphSessionLineage{
		Strategy:        node.Config.SessionStrategy,
		SessionID:       outflowSession,
		ParentSessionID: inflowSession,
	}
	if lineage.Strategy == "" {
		lineage.Strategy = model.GraphSessionStrategyNew
	}
	sc.run.Resume.SessionLineageByKey[instanceKeyString(key)] = lineage
}

// resolveEdge records an edge's terminal status (active/pruned) for the target
// instance, accumulates an activated upstream's contribution for the target
// join, and decrements the target's unresolved in-edge count — deciding the
// target when it reaches zero. The target shares the source's scope (the
// validator forbids edges crossing container boundaries).
func (sc *scheduler) resolveEdge(ctx context.Context, scope *scopeRun, e model.GraphEdge, active bool, contrib UpstreamSnapshot) {
	targetKey := scopeKey(scope.prefix, e.TargetNodeID)
	targetKeyStr := instanceKeyString(targetKey)
	sourceKey := scopeKey(scope.prefix, e.SourceNodeID)
	status := model.GraphEdgeStatusActive
	reason := ""
	if !active {
		status = model.GraphEdgeStatusPruned
		reason = "upstream pruned"
	} else {
		sc.contribs[targetKeyStr] = append(sc.contribs[targetKeyStr], contrib)
		sc.anyActive[targetKeyStr] = true
	}
	sc.edges[edgeStateKey(e.ID, targetKey)] = model.GraphEdgeState{
		EdgeID:            e.ID,
		SourceInstanceKey: sourceKey,
		TargetInstanceKey: targetKey,
		Status:            status,
		ResolvedAt:        time.Now().UnixMilli(),
		Reason:            reason,
	}
	sc.svc.appendEvent(ctx, sc.run.ID, model.GraphEventTypeEdgeResolved, &targetKey, e.TargetNodeID, e.ID, "edge "+string(status), nil)
	logger.Infof(ctx, "[graph] edge resolved: runId=%s edgeId=%s source=%s target=%s targetKey=%s status=%s remainingBefore=%d activeInputs=%d",
		sc.run.ID, e.ID, e.SourceNodeID, e.TargetNodeID, targetKeyStr, status, sc.inRemaining[targetKeyStr], len(sc.contribs[targetKeyStr]))

	if _, ok := sc.inRemaining[targetKeyStr]; !ok {
		sc.inRemaining[targetKeyStr] = sc.inDegree[e.TargetNodeID]
	}
	sc.inRemaining[targetKeyStr]--
	if sc.inRemaining[targetKeyStr] > 0 {
		logger.Infof(ctx, "[graph] join waiting: runId=%s nodeId=%s key=%s remaining=%d activeInputs=%d",
			sc.run.ID, e.TargetNodeID, targetKeyStr, sc.inRemaining[targetKeyStr], len(sc.contribs[targetKeyStr]))
		return
	}
	logger.Infof(ctx, "[graph] join ready: runId=%s nodeId=%s key=%s activeInputs=%d",
		sc.run.ID, e.TargetNodeID, targetKeyStr, len(sc.contribs[targetKeyStr]))
	visible, writers := MergeVisibleSnapshotsWithWriters(sc.contribs[targetKeyStr])
	sc.decide(ctx, scope, sc.nodesByID[e.TargetNodeID], targetKey, visible, writers, pickInflowSession(sc.contribs[targetKeyStr]))
}

// decide is invoked once a node instance's every in-edge is resolved. ≥1 active
// in-edge activates the instance (execute / route / mark-end / drive-loop);
// all-pruned prunes it and propagates the prune downstream. inflowSession is the
// session flowing into the instance (§3 会话血缘), resolved from its activated
// in-edges.
func (sc *scheduler) decide(ctx context.Context, scope *scopeRun, node model.GraphNode, key model.GraphInstanceKey, visible, writers map[string]string, inflowSession string) {
	// Defensive idempotence (also relied on by resume): an instance already in a
	// reliable terminal state (succeeded/skipped) is never re-decided or re-run.
	if st, ok := sc.instances[instanceKeyString(key)]; ok {
		if st.Status == model.GraphInstanceStatusSucceeded || st.Status == model.GraphInstanceStatusSkipped {
			return
		}
	}
	if !sc.anyActive[instanceKeyString(key)] {
		logger.Infof(ctx, "[graph] node pruned by inputs: runId=%s nodeId=%s key=%s", sc.run.ID, node.ID, instanceKeyString(key))
		sc.pruneNode(ctx, scope, node, key)
		return
	}
	visible = sc.overlayCurrentInitialVariables(visible, writers)
	switch node.Type {
	case model.GraphNodeTypeEnd:
		if node.ParentID == "" {
			// Main-graph end: a terminus is reached (other paths keep running).
			sc.endReached = true
			// End node hook (§ 节点 Hook): fire once per reached main-graph end.
			// End nodes record NO instance, so the succeeded/skipped idempotence
			// guard above cannot dedup them — endHookFired does, and seedResume
			// pre-marks already-reached ends so a resume never re-fires.
			keyStr := instanceKeyString(key)
			if !sc.endHookFired[keyStr] {
				sc.endHookFired[keyStr] = true
				if script, run := sc.resolveEndHook(node); run {
					sc.fireHook(ctx, node, key, visible, visible[lastAssistantKey], script, "end")
				}
			}
		} else {
			// Internal loop end: contribute its visible snapshot to the round-end
			// join (§2). End nodes have no out-edges; this is synchronous. The
			// inflow session is carried so it flows into the next round / out of
			// the loop container (§3 会话血缘).
			scope.roundContribs = append(scope.roundContribs, UpstreamSnapshot{
				NodeID:           node.ID,
				Variables:        visible,
				Writers:          writers,
				LastAssistantMsg: visible[lastAssistantKey],
				SessionID:        inflowSession,
			})
		}
	case model.GraphNodeTypeIfElse:
		sc.decideIfElse(ctx, scope, node, key, visible, writers, inflowSession)
	case model.GraphNodeTypeShell, model.GraphNodeTypePrompt, model.GraphNodeTypeClarify:
		sc.enqueue(ctx, scope, node, key, visible, writers, inflowSession)
	case model.GraphNodeTypeLoop:
		sc.startLoop(ctx, scope, node, key, visible, writers, inflowSession)
	case model.GraphNodeTypeStart:
		// A start with in-edges is illegal (caught at save time); ignore.
	default:
		sc.failRunSched(ctx, fmt.Errorf("node %s has type %s which is not supported by the scheduler", node.ID, node.Type))
	}
}

// decideIfElse evaluates the routing condition against the instance's visible
// snapshot, activates the yes/no out-edge matching the result and prunes the
// other. The If-Else instance itself produces nothing and is recorded as
// succeeded. It runs synchronously in the scheduler goroutine (no worker slot).
// It passes the inflow session through unchanged (If-Else does not touch
// sessions) so downstream AI Providers on the chosen branch can still inherit it.
func (sc *scheduler) decideIfElse(ctx context.Context, scope *scopeRun, node model.GraphNode, key model.GraphInstanceKey, visible, writers map[string]string, inflowSession string) {
	keyStr := instanceKeyString(key)
	now := time.Now().UnixMilli()
	// Loop iteration vars are visible to a condition inside a loop body, on a
	// throwaway overlay only — `visible` is reused below for the persisted
	// instance snapshot and the downstream contribution, so it must stay pristine.
	in := CondEvalInput{Variables: withLoopVars(visible, scope), Disabled: sc.disabled}
	result, cerr := EvaluateCondition(node.Config.Condition, in)
	if cerr != nil {
		rerr := runtimeError(sc.run.ID, key, node, cerr)
		sc.instances[keyStr] = model.GraphInstanceState{
			Key: key, NodeID: node.ID, NodeTitle: node.Title, NodeType: node.Type,
			Status: model.GraphInstanceStatusFailed, Version: sc.run.CurrentVersion,
			VisibleVariables: visible, VariableWriters: cloneStringMap(writers), StartedAt: now, FinishedAt: now, Error: rerr,
		}
		sc.run.LastError = rerr
		updateRunProgress(sc.run, sc.instances)
		sc.run.Progress.LastError = rerr.Message
		sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceFailed, key, node.ID, cerr.Error(), rerr)
		sc.markFailed(ctx, now)
		return
	}

	// Persist the passthrough session on the instance (§3 会话血缘): If-Else does
	// not touch sessions, but resume rebuilds a target's contribs from the SOURCE
	// instance's persisted SessionID (resumeSourceContrib). Without this, an
	// `inherit` AI Provider whose active upstream is an If-Else loses its inflow session
	// across a stop/resume and fails with "no upstream session to inherit".
	sc.instances[keyStr] = model.GraphInstanceState{
		Key: key, NodeID: node.ID, NodeTitle: node.Title, NodeType: node.Type,
		Status: model.GraphInstanceStatusSucceeded, Version: sc.run.CurrentVersion,
		VisibleVariables: visible, VariableWriters: cloneStringMap(writers), StartedAt: now, FinishedAt: now,
		SessionID: inflowSession,
	}
	sc.varsByKey[keyStr] = cloneStringMap(visible)
	sc.writersByKey[keyStr] = cloneStringMap(writers)
	updateRunProgress(sc.run, sc.instances)
	if sc.checkRunLimits(ctx) {
		return
	}
	sc.persist(ctx)
	sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceCompleted, key, node.ID, fmt.Sprintf("if-else routed to %v", boolPort(result)), nil)
	logger.Infof(ctx, "[graph] if-else routed: runId=%s nodeId=%s key=%s chosen=%s",
		sc.run.ID, node.ID, keyStr, boolPort(result))

	chosen := model.GraphEdgePortYes
	if !result {
		chosen = model.GraphEdgePortNo
	}
	contrib := UpstreamSnapshot{NodeID: node.ID, Variables: visible, Writers: writers, LastAssistantMsg: visible[lastAssistantKey], SessionID: inflowSession}
	for _, e := range sc.outEdges[node.ID] {
		active := e.SourcePort == chosen
		sc.resolveEdge(ctx, scope, e, active, contrib)
		if sc.failed {
			return
		}
	}
}

// pruneNode records a pruned business instance as skipped (it was counted in the
// progress denominator) and prunes all of its out-edges, propagating the prune
// so downstream joins do not wait forever. Runs synchronously (no worker slot,
// no scope.live change).
func (sc *scheduler) pruneNode(ctx context.Context, scope *scopeRun, node model.GraphNode, key model.GraphInstanceKey) {
	if isBusiness(node.Type) {
		keyStr := instanceKeyString(key)
		now := time.Now().UnixMilli()
		sc.instances[keyStr] = model.GraphInstanceState{
			Key: key, NodeID: node.ID, NodeTitle: node.Title, NodeType: node.Type,
			Status: model.GraphInstanceStatusSkipped, Version: sc.run.CurrentVersion,
			StartedAt: now, FinishedAt: now, BlockedReason: "all in-edges pruned",
		}
		// Denominator 回算 (§4): this instance was counted in the static bound but
		// materialized as skipped — it will never complete, so reclaim it from the
		// denominator (rather than leaving it in the numerator). A pruned loop
		// container additionally reclaims the subgraph instances of rounds that
		// never ran. Both happen before updateRunProgress/persist/appendEvent so the
		// corrected TotalCount rides out on the instanceSkipped SSE event.
		sc.denomAdjust(-1)
		if node.Type == model.GraphNodeTypeLoop {
			sc.denomAdjust(-loopMaxRounds(sc.cfg.RunConfig, node) * sc.loopSubgraphBusinessCount(node.ID))
		}
		updateRunProgress(sc.run, sc.instances)
		if sc.checkRunLimits(ctx) {
			return
		}
		sc.persist(ctx)
		sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceSkipped, key, node.ID, "instance pruned", nil)
		logger.Infof(ctx, "[graph] node skipped: runId=%s nodeId=%s key=%s reason=%s",
			sc.run.ID, node.ID, keyStr, "all in-edges pruned")
	}
	for _, e := range sc.outEdges[node.ID] {
		sc.resolveEdge(ctx, scope, e, false, UpstreamSnapshot{})
		if sc.failed {
			return
		}
	}
}

// enqueue records a business instance as running and pushes it onto the ready
// queue for the worker pool to dispatch, marking the owning scope as having one
// more async unit in flight. inflowSession travels with the ready item so the
// worker can fork it for an `inherit` AI 提供商 (§3 会话血缘).
func (sc *scheduler) enqueue(ctx context.Context, scope *scopeRun, node model.GraphNode, key model.GraphInstanceKey, visible, writers map[string]string, inflowSession string) {
	if sc.stopScheduling {
		return
	}
	keyStr := instanceKeyString(key)
	startedAt := time.Now().UnixMilli()
	// Engine-injected runtime vars (innermost loop's QUARTET_LOOP_* context, nil
	// in the main scope, plus _current_time). Computed once here so both the
	// display-script seed below and the execution path see the identical values.
	loopVars := runtimeVars(scope)
	state := model.GraphInstanceState{
		Key: key, NodeID: node.ID, NodeTitle: node.Title, NodeType: node.Type,
		Status: model.GraphInstanceStatusRunning, Version: executionVersionForInstance(sc.run, key),
		VisibleVariables: cloneStringMap(visible), VariableWriters: cloneStringMap(writers), StartedAt: startedAt,
	}
	// Graph Shell 默认新开一个 session: mint the Shell node's display session and
	// record the script as its user message *now*, at enqueue time, so the Chat
	// sidebar lists the session — and shows the script — the instant the node
	// starts rather than only after a slow shell (e.g. `sleep 10`) exits. The
	// assistant-side output is appended when the node completes (handleResult /
	// failInstance). Display-only and best-effort: a failure is logged and
	// swallowed, leaving the node without a display session.
	if node.Type == model.GraphNodeTypeShell {
		if recorder, ok := sc.runner.(ShellSessionRecorder); ok {
			// Substitute against the loop iteration vars too so the recorded script
			// matches what actually executes (executeShellNode injects the same
			// vars); otherwise the sidebar would show an unsubstituted
			// {{QUARTET_LOOP_INDEX}}. mergeLoopVars clones, leaving `visible` intact.
			script := substituteVariables(node.Config.Script, mergeLoopVars(visible, loopVars), sc.disabled)
			sid, err := recorder.BeginShellSession(ctx, sc.run.JobID, script, startedAt)
			if err != nil {
				logger.Warnf(ctx, "[graph] begin shell session failed: runId=%s nodeId=%s err=%v", sc.run.ID, node.ID, err)
			} else {
				state.DisplaySessionID = sid
			}
		}
	}
	sc.instances[keyStr] = state
	sc.varsByKey[keyStr] = cloneStringMap(visible)
	sc.writersByKey[keyStr] = cloneStringMap(writers)
	updateRunProgress(sc.run, sc.instances)
	if sc.checkRunLimits(ctx) {
		return
	}
	sc.persist(ctx)
	sc.appendInstanceEvent(ctx, model.GraphEventTypeInstanceStarted, key, node.ID, "instance started", nil)
	logger.Infof(ctx, "[graph] node ready: runId=%s nodeId=%s key=%s type=%s version=%d visibleVars=%d readyBefore=%d",
		sc.run.ID, node.ID, keyStr, node.Type, sc.run.CurrentVersion, len(visible), len(sc.ready))
	scope.live++
	sc.ready = append(sc.ready, readyItem{
		node:          node,
		outEdges:      cloneGraphEdges(sc.outEdges[node.ID]),
		run:           cloneGraphRun(sc.run),
		runConfig:     sc.cfg.RunConfig,
		disabled:      cloneStringSet(sc.disabled),
		key:           key,
		visible:       visible,
		writers:       cloneStringMap(writers),
		scope:         scope,
		inflowSession: inflowSession,
		loopVars:      loopVars,
	})
}

// markFailed transitions the run to failed; cancellation of in-flight workers is
// handled by the caller. Already-terminal instances are left untouched.
func (sc *scheduler) markFailed(ctx context.Context, finishedAt int64) {
	sc.failed = true
	sc.run.Status = model.GraphRunStatusFailed
	sc.run.FinishedAt = finishedAt
	sc.run.UpdatedAt = time.Now()
	if sc.jobs != nil {
		_ = sc.jobs.SetGraphRunState(ctx, sc.run.JobID, sc.run.ID, model.JobStatusFailed, model.GraphRunStatusFailed, sc.run.StartedAt, finishedAt, "")
	}
	logger.Errorf(ctx, "[graph] run failed: runId=%s jobId=%s status=%s error=%v", sc.run.ID, sc.run.JobID, sc.run.Status, sc.run.LastError)
}

func (sc *scheduler) finishForContextError(ctx context.Context, err error) {
	finishedAt := time.Now().UnixMilli()
	if errors.Is(err, context.DeadlineExceeded) {
		timeout := jobTimeout(sc.cfg.RunConfig)
		rerr := &model.GraphRuntimeError{
			RunID:     sc.run.ID,
			Message:   fmt.Sprintf("job timed out after %s: %v", timeout, err),
			CanResume: true,
		}
		sc.interruptRunning(ctx, "job timed out")
		sc.run.LastError = rerr
		sc.run.Status = model.GraphRunStatusTimedOut
		sc.run.FinishedAt = finishedAt
		sc.run.UpdatedAt = time.Now()
		if sc.run.Progress != nil {
			sc.run.Progress.LastError = rerr.Message
		}
		// Snapshot in-flight loop scopes so a resume after timeout continues each
		// loop from its current round instead of re-running it from round 0.
		sc.snapshotLoopState()
		sc.persist(ctx)
		sc.svc.appendEvent(ctx, sc.run.ID, model.GraphEventTypeError, nil, "", "", rerr.Message, rerr)
		logger.Errorf(ctx, "[graph] job timeout: runId=%s jobId=%s timeout=%s err=%v", sc.run.ID, sc.run.JobID, timeout, err)
		if sc.jobs != nil {
			_ = sc.jobs.SetGraphRunState(ctx, sc.run.JobID, sc.run.ID, model.JobStatusFailed, model.GraphRunStatusTimedOut, sc.run.StartedAt, finishedAt, "")
		}
		return
	}
	sc.failRunSched(ctx, err)
}

// failRunSched fails the run for a scheduler-level reason (no end reached, loop
// max iterations exhausted, unexpected node type) not tied to a single node
// instance.
func (sc *scheduler) failRunSched(ctx context.Context, err error) {
	finishedAt := time.Now().UnixMilli()
	rerr := &model.GraphRuntimeError{RunID: sc.run.ID, Message: err.Error(), CanResume: true}
	sc.run.LastError = rerr
	updateRunProgress(sc.run, sc.instances)
	if sc.run.Progress != nil {
		sc.run.Progress.LastError = err.Error()
	}
	sc.svc.appendEvent(ctx, sc.run.ID, model.GraphEventTypeError, nil, "", "", err.Error(), rerr)
	logger.Errorf(ctx, "[graph] scheduler failure: runId=%s jobId=%s err=%v", sc.run.ID, sc.run.JobID, err)
	sc.markFailed(ctx, finishedAt)
	sc.persist(ctx)
}

func (sc *scheduler) checkRunLimits(ctx context.Context) bool {
	if err := sc.runLimitError(); err != nil {
		sc.failRunSched(ctx, err)
		return true
	}
	return false
}

func (sc *scheduler) runLimitError() error {
	instanceLimit := effectiveInstanceLimit(sc.cfg.RunConfig)
	if len(sc.instances) > instanceLimit {
		return fmt.Errorf("graph run instance limit exceeded: current instances=%d, limit=%d", len(sc.instances), instanceLimit)
	}
	snapshotLimit := effectiveSnapshotByteLimit(sc.cfg.RunConfig)
	snapshotBytes := graphSnapshotBytes(sc.varsByKey)
	if snapshotBytes > snapshotLimit {
		return fmt.Errorf("graph run snapshot byte limit exceeded: current snapshot bytes=%d, limit=%d", snapshotBytes, snapshotLimit)
	}
	return nil
}

func effectiveInstanceLimit(cfg model.GraphRunConfig) int {
	if cfg.InstanceLimit <= 0 {
		return defaultGraphInstanceLimit
	}
	return cfg.InstanceLimit
}

func effectiveSnapshotByteLimit(cfg model.GraphRunConfig) int64 {
	if cfg.SnapshotByteLimit <= 0 {
		return defaultGraphSnapshotByteLimit
	}
	return cfg.SnapshotByteLimit
}

func graphSnapshotBytes(vars map[string]map[string]string) int64 {
	data, err := json.Marshal(vars)
	if err != nil {
		return int64(len(fmt.Sprintf("%v", vars)))
	}
	return int64(len(data))
}

func (sc *scheduler) persist(ctx context.Context) {
	if err := sc.svc.persistRuntimeState(ctx, sc.run, sc.instances, sc.edges, sc.varsByKey); err != nil {
		logger.Errorf(ctx, "[graph] persist run state failed: runId=%s err=%v", sc.run.ID, err)
	}
}

func (sc *scheduler) appendInstanceEvent(ctx context.Context, typ model.GraphEventType, key model.GraphInstanceKey, nodeID, msg string, rerr *model.GraphRuntimeError) {
	// Instance lifecycle events carry no progress snapshot — progress is sourced
	// exclusively from the run snapshot (progress.json via GET /job/:jobId/graph-run).
	// The frontend reconciles node status by re-fetching that snapshot on these
	// events. Embedding the snapshot here used to grow the persisted event log
	// quadratically with iteration count on long loops.
	sc.svc.appendEvent(ctx, sc.run.ID, typ, &key, nodeID, "", msg, rerr)
}

func boolPort(yes bool) model.GraphEdgePort {
	if yes {
		return model.GraphEdgePortYes
	}
	return model.GraphEdgePortNo
}

// scopeKey builds an instance key for a node within a scope whose iteration
// prefix is `prefix` (nil/empty in the main graph → key == node ID).
func scopeKey(prefix []model.GraphLoopIteration, nodeID string) model.GraphInstanceKey {
	if len(prefix) == 0 {
		return model.GraphInstanceKey{NodeID: nodeID}
	}
	return model.GraphInstanceKey{NodeID: nodeID, Iterations: append([]model.GraphLoopIteration{}, prefix...)}
}

// concurrencyLimit resolves the effective global concurrency bound: 0 means the
// default (8); the validator already rejects values outside [0, maxConcurrency].
func concurrencyLimit(configured int) int {
	if configured <= 0 {
		return 8
	}
	if configured > maxConcurrency {
		return maxConcurrency
	}
	return configured
}

func jobTimeout(cfg model.GraphRunConfig) time.Duration {
	if cfg.JobTimeoutSec <= 0 {
		return 0
	}
	return time.Duration(cfg.JobTimeoutSec) * time.Second
}

func effectiveNodeTimeout(cfg model.GraphRunConfig, node model.GraphNode) time.Duration {
	if node.Config.TimeoutSeconds != nil {
		if *node.Config.TimeoutSeconds <= 0 {
			return 0
		}
		return time.Duration(*node.Config.TimeoutSeconds) * time.Second
	}
	if cfg.DefaultNodeTimeoutSec <= 0 {
		return 0
	}
	return time.Duration(cfg.DefaultNodeTimeoutSec) * time.Second
}

func contextWithNodeTimeout(parent context.Context, cfg model.GraphRunConfig, node model.GraphNode) (context.Context, context.CancelFunc) {
	timeout := effectiveNodeTimeout(cfg, node)
	if timeout <= 0 {
		return context.WithCancel(parent)
	}
	return context.WithTimeout(parent, timeout)
}

func nodeTimeoutErr(node model.GraphNode, timeout time.Duration, execErr error) error {
	msg := fmt.Sprintf("node %s timed out after %s", node.ID, timeout)
	if execErr == nil {
		return fmt.Errorf("%s: %w", msg, context.DeadlineExceeded)
	}
	return fmt.Errorf("%s: %w; execution error: %v", msg, context.DeadlineExceeded, execErr)
}

// ensureSchedulable rejects graphs the scheduler cannot run. With loop driving
// implemented (step 13) only the "no executable business node" guard remains;
// the config is assumed already validated (well-formed scopes, ports, acyclic
// per scope), so no further structural checks are needed here.
func ensureSchedulable(cfg model.GraphConfig) error {
	for _, n := range cfg.Nodes {
		if isBusiness(n.Type) {
			return nil
		}
	}
	return fmt.Errorf("%w: no executable business nodes", ErrGraphRunUnsupported)
}
