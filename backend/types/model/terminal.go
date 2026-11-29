package model

type TerminalSize struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

func (s TerminalSize) Valid() bool {
	return s.Cols >= 2 && s.Cols <= 512 && s.Rows >= 1 && s.Rows <= 256
}

type TerminalPrepareRequest struct {
	JobID       string `json:"jobId,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	Workdir     string `json:"workdir,omitempty"`
	TerminalSize
}

type TerminalPrepareResponse struct {
	ID      string `json:"id"`
	Workdir string `json:"workdir"`
}
