//go:build !darwin

package aiproviderproxy

import "context"

func canAuthorizeWarpManager(context.Context) bool {
	return false
}

func authorizeWarpManager(context.Context) error {
	return errWarpAuthorizationUnavailable
}
