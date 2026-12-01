//go:build !darwin

package agentproxy

import "context"

func canAuthorizeWarpManager(context.Context) bool {
	return false
}

func authorizeWarpManager(context.Context) error {
	return errWarpAuthorizationUnavailable
}
