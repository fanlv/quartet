package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/fanlv/quartet/backend/pkg/executil"
	"github.com/fanlv/quartet/backend/types/agui"
)

// OpenCode writes one step-finish part per inference, while PromptResponse
// contains the last assistant message's counters. Some adapters omit the
// user message ID, in which case a single user message in the prompt window
// identifies the turn. An ambiguous window leaves the native totals absent.
const openCodeUsageQuery = `
WITH prompt AS (
  SELECT MIN(id) AS id FROM message
  WHERE session_id = '%[1]s' AND data ->> '$.role' = 'user'
    AND (id = '%[2]s' OR ('%[2]s' = '' AND time_created BETWEEN %[3]d AND %[4]d))
  HAVING COUNT(*) = 1
)
SELECT
  (m.data ->> '$.providerID') || '/' || (m.data ->> '$.modelID') AS ModelID,
  SUM(COALESCE(p.data ->> '$.tokens.input', 0)) AS Input,
  SUM(COALESCE(p.data ->> '$.tokens.output', 0) + COALESCE(p.data ->> '$.tokens.reasoning', 0)) AS Output,
  SUM(COALESCE(p.data ->> '$.tokens.cache.read', 0)) AS CacheRead,
  SUM(COALESCE(p.data ->> '$.tokens.cache.write', 0)) AS CacheWrite,
  SUM(COALESCE(p.data ->> '$.tokens.reasoning', 0)) AS Reasoning,
  SUM(COALESCE(p.data ->> '$.cost', 0)) AS CostUSD
FROM message m
JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id
WHERE m.session_id = '%[1]s' AND m.data ->> '$.parentID' = (SELECT id FROM prompt)
  AND m.data ->> '$.role' = 'assistant' AND p.data ->> '$.type' = 'step-finish'
GROUP BY m.data ->> '$.providerID', m.data ->> '$.modelID'
`

func (c *Conn) OpenCodePromptUsage(ctx context.Context, sessionID SessionID, userMessageID string, startedAt, finishedAt time.Time) ([]agui.PromptModelUsage, error) {
	if c.cmd == nil || c.program == "" || !openCodeID(string(sessionID), "ses_") {
		return nil, nil
	}
	if userMessageID != "" && !openCodeID(userMessageID, "msg_") {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	query := fmt.Sprintf(openCodeUsageQuery, sessionID, userMessageID, startedAt.UnixMilli(), finishedAt.UnixMilli())
	cmd := executil.CommandContext(ctx, c.program, "db", "--pure", "--format", "json", query)
	cmd.Dir = c.cmd.Dir
	cmd.Env = c.cmd.Env
	cmd.WaitDelay = 500 * time.Millisecond
	out, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return nil, fmt.Errorf("OpenCode usage query: %w: %s", err, strings.TrimSpace(string(exit.Stderr)))
		}
		return nil, fmt.Errorf("OpenCode usage query: %w", err)
	}
	var rows []agui.PromptModelUsage
	if err := json.Unmarshal(out, &rows); err != nil {
		return nil, fmt.Errorf("decode OpenCode usage query: %w", err)
	}
	return rows, nil
}

// OpenCode IDs have fixed prefixes and ASCII identifiers. Restrict these
// before passing them as literals to the CLI's SQL entry point.
func openCodeID(id, prefix string) bool {
	suffix, ok := strings.CutPrefix(id, prefix)
	if !ok || len(suffix) == 0 || len(suffix) > 120 {
		return false
	}
	for _, ch := range suffix {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '-') {
			return false
		}
	}
	return true
}
