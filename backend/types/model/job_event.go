package model

type JobStartedEvent struct {
	BaseEvent
}

// RunOutcome records the result of the turn that just ended. In a Graph
// discussion the event type describes the workflow status, while RunOutcome
// describes the discussion turn.
type RunOutcome string

const (
	RunOutcomeCompleted RunOutcome = "completed"
	RunOutcomeStopped   RunOutcome = "stopped"
	RunOutcomeFailed    RunOutcome = "failed"
)

type JobCompletedEvent struct {
	BaseEvent
	RunOutcome          RunOutcome `json:"runOutcome,omitempty"`
	TotalTurnDurationMs int64      `json:"totalTurnDurationMs"`
}

type JobStoppedEvent struct {
	BaseEvent
	RunOutcome          RunOutcome `json:"runOutcome,omitempty"`
	TotalTurnDurationMs int64      `json:"totalTurnDurationMs"`
}

type JobFailedEvent struct {
	BaseEvent
	Message             string     `json:"message"`
	RunOutcome          RunOutcome `json:"runOutcome,omitempty"`
	TotalTurnDurationMs int64      `json:"totalTurnDurationMs"`
}
