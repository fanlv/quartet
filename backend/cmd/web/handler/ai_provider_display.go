package handler

import (
	"context"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/model"
)

// aiProviderDisplayResolveMaxIDs bounds one resolve request so a caller cannot
// make the catalog scan an unbounded identifier list.
const aiProviderDisplayResolveMaxIDs = 200

// AIProviderDisplayInfoResolve batch-resolves historical AI Provider references
// (session serve commands, graph node snapshot AI Provider types) to their minimal
// display projection. Identifiers that match no retained record are simply
// absent from the result — the client renders those as an unknown AI Provider.
func (h *Handler) AIProviderDisplayInfoResolve(ctx context.Context, c *app.RequestContext) {
	var req model.ResolveAIProviderDisplayInfoRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request")
		return
	}
	if len(req.IDs) == 0 {
		httputil.BadRequest(c, "ids is required")
		return
	}
	if len(req.IDs) > aiProviderDisplayResolveMaxIDs {
		httputil.BadRequest(c, "ids exceeds the maximum of 200 per request")
		return
	}
	aiProviders, err := h.aiProviderCatalog.ResolveDisplayInfos(ctx, req.IDs)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.display-info.resolve", err)
		return
	}
	for id, info := range aiProviders {
		info.IconURL = IconCacheURL(info.IconURL)
		aiProviders[id] = info
	}
	c.JSON(http.StatusOK, model.ResolveAIProviderDisplayInfoResponse{AIProviders: aiProviders})
}

// resolvePublicAIProviders resolves the minimal display info attached to public
// share responses. Failures stay out of the share payload: they are logged
// and the response simply carries no AI Providers.
func (h *Handler) resolvePublicAIProviders(ctx context.Context, refs []string, jobID string) map[string]model.AIProviderDisplayInfo {
	if len(refs) == 0 {
		return nil
	}
	aiProviders, err := h.aiProviderCatalog.ResolveDisplayInfos(ctx, refs)
	if err != nil {
		logger.Warnf(ctx, "[AI Provider.display-info] public resolve failed: %v", err)
		return nil
	}
	if len(aiProviders) == 0 {
		return nil
	}
	for ref, info := range aiProviders {
		if isRemoteIconURL(info.IconURL) {
			info.IconURL = PublicAIProviderIconURL(jobID, info.AIProviderID)
		}
		aiProviders[ref] = info
	}
	return aiProviders
}

// collectGraphRunAIProviderRefs gathers AI Provider references from durable runtime
// bindings: the base/version snapshots and every persisted Job session. It
// deliberately does not enumerate node config AIProviderType fields because inherit
// nodes keep hidden, non-executing values there; their real AI Provider comes from the
// upstream session binding. Must run before slimGraphRunStatus strips snapshots.
func (h *Handler) collectGraphRunAIProviderRefs(resp *model.GraphRunStatusResponse, job *model.Job) []string {
	var refs []string
	seen := make(map[string]bool)
	add := func(ref string) {
		if ref == "" || seen[ref] {
			return
		}
		seen[ref] = true
		refs = append(refs, ref)
	}
	addSnapshotRefs := func(snapshots map[string]model.GraphAIProviderSnapshot) {
		for _, snapshot := range snapshots {
			if snapshot.AIProviderType != "" {
				add(snapshot.AIProviderType)
				continue
			}
			add(snapshot.AIProviderID)
		}
	}
	if resp != nil && resp.Run != nil {
		addSnapshotRefs(resp.Run.BaseSnapshot.AIProviderSnapshots)
		for _, version := range resp.Run.Versions {
			addSnapshotRefs(version.AIProviderSnapshots)
		}
	}
	if job != nil {
		for _, sessionID := range jobAllSessionIDs(job) {
			if session, ok := h.lookupSession(sessionID); ok && session != nil {
				if session.AIProviderID != "" {
					add(session.AIProviderID)
					continue
				}
				add(session.Type)
			}
		}
	}
	return refs
}
