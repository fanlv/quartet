package acp

import (
	"context"
	"log/slog"
	"slices"
	"strings"

	"github.com/fanlv/quartet/backend/pkg/logger"
)

type sdkLogHandler struct {
	attrs []string
	group string
}

func (sdkLogHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h sdkLogHandler) Handle(ctx context.Context, record slog.Record) error {
	var message strings.Builder
	message.WriteString("[ACP-SDK] ")
	message.WriteString(record.Message)
	for _, attr := range h.attrs {
		message.WriteByte(' ')
		message.WriteString(attr)
	}
	record.Attrs(func(attr slog.Attr) bool {
		message.WriteByte(' ')
		message.WriteString(h.group)
		message.WriteString(attr.String())
		return true
	})
	switch {
	case record.Level >= slog.LevelError:
		logger.Errorf(ctx, "%s", message.String())
	case record.Level >= slog.LevelWarn:
		logger.Warnf(ctx, "%s", message.String())
	case record.Level >= slog.LevelInfo:
		logger.Infof(ctx, "%s", message.String())
	default:
		logger.Debugf(ctx, "%s", message.String())
	}
	return nil
}

func (h sdkLogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	h.attrs = slices.Clone(h.attrs)
	for _, attr := range attrs {
		h.attrs = append(h.attrs, h.group+attr.String())
	}
	return h
}

func (h sdkLogHandler) WithGroup(name string) slog.Handler {
	if name != "" {
		h.group += name + "."
	}
	return h
}
