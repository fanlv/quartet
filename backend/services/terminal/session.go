package terminal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
	"github.com/gorilla/websocket"
)

const (
	pingInterval = 15 * time.Second
	pongTimeout  = 45 * time.Second
	writeTimeout = 5 * time.Second
	maxFrameSize = 64 << 10
	outputWindow = 16
)

type process struct {
	io.ReadWriter
	shell  string
	resize func(model.TerminalSize) error
	wait   func() (int, error)
	close  func()
	kill   func()
}

type serverMessage struct {
	Type     string `json:"type"`
	Workdir  string `json:"workdir,omitempty"`
	Shell    string `json:"shell,omitempty"`
	ExitCode *int   `json:"exitCode,omitempty"`
	Message  string `json:"message,omitempty"`
}

func writeJSON(conn *websocket.Conn, message serverMessage) error {
	_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	return conn.WriteJSON(message)
}

func sendError(conn *websocket.Conn, err error) {
	_ = writeJSON(conn, serverMessage{Type: "error", Message: err.Error()})
}

func relay(ctx context.Context, conn *websocket.Conn, p *process, workdir string, authorize func() error) error {
	ctx, cancel := context.WithCancel(ctx)
	output := make(chan []byte, 1)
	outputResult := make(chan error, 1)
	go func() {
		defer close(output)
		outputResult <- readOutput(ctx, p, output)
	}()

	var exitCode int
	var waitErr error
	processDone := make(chan struct{})
	go func() {
		exitCode, waitErr = p.wait()
		close(processDone)
	}()
	defer func() {
		cancel()
		_ = conn.Close()
		p.close()
		timer := time.NewTimer(500 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-processDone:
		case <-timer.C:
			p.kill()
			<-processDone
		}
	}()

	if err := writeJSON(conn, serverMessage{Type: "ready", Workdir: workdir, Shell: p.shell}); err != nil {
		return err
	}
	conn.SetReadLimit(maxFrameSize)
	_ = conn.SetReadDeadline(time.Now().Add(pongTimeout))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(pongTimeout))
	})
	inputDone := make(chan error, 1)
	acknowledged := make(chan struct{}, outputWindow)
	go func() { inputDone <- readInput(conn, p, acknowledged) }()
	ping := time.NewTicker(pingInterval)
	defer ping.Stop()

	waiting := (<-chan struct{})(processDone)
	var drainDeadline <-chan time.Time
	inFlight := 0
	for waiting != nil || output != nil {
		// Keep at most one window of output ahead of the browser's parser.
		// Input and heartbeats continue even when a slow renderer falls behind.
		readable := output
		if inFlight >= outputWindow {
			readable = nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-inputDone:
			var inputErr *terminalInputError
			if errors.As(err, &inputErr) {
				sendError(conn, err)
			}
			return err
		case <-ping.C:
			if err := authorize(); err != nil {
				sendError(conn, err)
				return err
			}
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)); err != nil {
				return err
			}
		case <-acknowledged:
			inFlight = max(0, inFlight-1)
		case data, ok := <-readable:
			if !ok {
				output = nil
				if err := <-outputResult; err != nil && !errors.Is(err, io.EOF) {
					sendError(conn, err)
					return err
				}
				continue
			}
			_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if err := conn.WriteMessage(websocket.BinaryMessage, data); err != nil {
				return err
			}
			inFlight++
		case <-waiting:
			waiting = nil
			// Drain any final output. A background process may still hold
			// the terminal open after the shell exits.
			drainDeadline = time.After(time.Second)
		case <-drainDeadline:
			output = nil
		}
	}
	if waitErr != nil {
		sendError(conn, waitErr)
		return waitErr
	}
	if err := writeJSON(conn, serverMessage{Type: "exit", ExitCode: &exitCode}); err != nil {
		return err
	}
	return conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(writeTimeout))
}

func readOutput(ctx context.Context, p *process, output chan<- []byte) error {
	buffer := make([]byte, 16<<10)
	for {
		n, err := p.Read(buffer)
		if n > 0 {
			select {
			case output <- append([]byte(nil), buffer[:n]...):
			case <-ctx.Done():
				// On Windows closing the pseudo-console can write final
				// bytes to a synchronous pipe. Keep draining until it closes.
				_, _ = io.Copy(io.Discard, p)
				return ctx.Err()
			}
		}
		if err != nil {
			return err
		}
	}
}

type terminalInputError struct{ error }

func readInput(conn *websocket.Conn, p *process, acknowledged chan<- struct{}) error {
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		switch kind {
		case websocket.BinaryMessage:
			if _, err := p.Write(data); err != nil {
				return &terminalInputError{fmt.Errorf("write terminal input: %w", err)}
			}
		case websocket.TextMessage:
			if string(data) == "ack" {
				select {
				case acknowledged <- struct{}{}:
				default:
				}
				continue
			}
			var resize model.TerminalSize
			if err := json.Unmarshal(data, &resize); err != nil {
				return &terminalInputError{fmt.Errorf("decode terminal resize: %w", err)}
			}
			if !resize.Valid() {
				return &terminalInputError{fmt.Errorf("invalid terminal size %d×%d", resize.Cols, resize.Rows)}
			}
			if err := p.resize(resize); err != nil {
				return &terminalInputError{fmt.Errorf("resize terminal: %w", err)}
			}
		}
	}
}
