package graph

import "sort"

// Visible variable snapshot merging for joins (§3 可见性 / join 合并).
//
// The only source of read truth at run time is each execution instance's
// visible variable snapshot. A node with one in-edge inherits its upstream's
// post-completion snapshot; a node with multiple in-edges (a join) merges the
// snapshots of its ACTIVATED upstreams once all in-edges are resolved (pruned
// upstreams do not participate).
//
// This file provides the pure merge function; WHEN the scheduler calls it and
// how it serializes the write to disk belong to the scheduler (steps 10/11).

// UpstreamSnapshot is one activated upstream's contribution to a join.
type UpstreamSnapshot struct {
	// NodeID is the upstream node's stable ID. Used to break ties for
	// _last_assistant_msg deterministically (ascending node ID, last wins).
	NodeID string
	// Variables is the upstream instance's visible variable snapshot, including
	// any named outputs and aliases it wrote.
	Variables map[string]string
	// Writers identifies variables written by a concrete node ID. Variables not
	// present here are still inherited from the run's initial variable table.
	Writers map[string]string
	// LastAssistantMsg is the upstream instance's raw final output
	// (_last_assistant_msg). Empty string is a valid value.
	LastAssistantMsg string
	// SessionID is the upstream instance's outflow session (§3 会话血缘): the
	// session an inheriting downstream AI Provider forks from. Empty when the upstream
	// chain has not yet created any session (e.g. before the first AI Provider node).
	SessionID string
}

const lastAssistantKey = reservedLastAssistant

func MergeVisibleSnapshotsWithWriters(upstreams []UpstreamSnapshot) (map[string]string, map[string]string) {
	merged := make(map[string]string)
	writers := make(map[string]string)
	if len(upstreams) == 0 {
		return merged, writers
	}

	// Sort by NodeID ascending so both variable tie-breaks and the
	// _last_assistant_msg pick are deterministic and replayable.
	sorted := make([]UpstreamSnapshot, len(upstreams))
	copy(sorted, upstreams)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].NodeID < sorted[j].NodeID })

	for _, up := range sorted {
		for k, v := range up.Variables {
			if k == lastAssistantKey {
				// _last_assistant_msg is resolved separately below; never let a
				// snapshot's own copy of it win the union by arrival.
				continue
			}
			merged[k] = v
			if writer := up.Writers[k]; writer != "" {
				writers[k] = writer
			} else {
				delete(writers, k)
			}
		}
	}

	// _last_assistant_msg: last position after ascending sort = greatest node ID.
	merged[lastAssistantKey] = sorted[len(sorted)-1].LastAssistantMsg
	writers[lastAssistantKey] = sorted[len(sorted)-1].NodeID
	return merged, writers
}

// pickInflowSession resolves the session an inheriting downstream AI Provider forks
// from when it has multiple activated in-edges (a join) — the same deterministic
// rule as _last_assistant_msg: the activated upstream with the greatest node ID
// (ascending sort, last wins), independent of arrival order, so the choice is
// stable across reruns and crash recovery. Upstreams without a session (empty
// SessionID) are skipped so an AI Provider join inherits from the nearest upstream
// that actually established a session. A multi-in-edge AI Provider MAY declare
// `inherit` (it forks this greatest-node-ID upstream session); the first-AI Provider
// save-time rule still guarantees every in-edge path carries an upstream AI Provider
// session. A single upstream degenerates to "inherit upstream session".
func pickInflowSession(upstreams []UpstreamSnapshot) string {
	chosen := ""
	chosenNode := ""
	for _, up := range upstreams {
		if up.SessionID == "" {
			continue
		}
		if chosen == "" || up.NodeID > chosenNode {
			chosen = up.SessionID
			chosenNode = up.NodeID
		}
	}
	return chosen
}
