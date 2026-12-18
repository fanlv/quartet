package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/sophia/backend/pkg/httputil"
	"github.com/fanlv/sophia/backend/services/messagepreset"
	"github.com/fanlv/sophia/backend/types/model"
)

func writeMessagePresetError(c *app.RequestContext, err error) {
	httputil.MapError(c, err, []httputil.ErrorMapping{
		{Err: messagepreset.ErrConflict, Status: http.StatusConflict},
		{Err: messagepreset.ErrValidation, Status: http.StatusBadRequest},
	})
}

// EffectiveMessagePresets serves older chat clients using the shared list.
func (h *Handler) EffectiveMessagePresets(_ context.Context, c *app.RequestContext) {
	result, err := h.messagePresetService.Get()
	if err != nil {
		writeMessagePresetError(c, err)
		return
	}
	c.JSON(http.StatusOK, map[string]any{
		"code":    result.Code,
		"agentId": c.Query("agentId"),
		"project": []model.MessagePreset{},
		"global":  result.Config.Messages,
	})
}

func (h *Handler) GetMessagePresets(_ context.Context, c *app.RequestContext) {
	result, err := h.messagePresetService.Get()
	if err != nil {
		writeMessagePresetError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func (h *Handler) SaveMessagePresets(_ context.Context, c *app.RequestContext) {
	var req model.SaveMessagePresetsRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	if strings.TrimSpace(req.Revision) == "" {
		httputil.BadRequest(c, "revision is required")
		return
	}
	result, err := h.messagePresetService.Save(req)
	if err != nil {
		writeMessagePresetError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}
