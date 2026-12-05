package aiproviderproxy

import (
	"context"
	"fmt"
	"os"
	"os/user"
	"strconv"
	"syscall"
	"time"

	"github.com/fanlv/quartet/scripts"
)

// Stage the embedded script inside a private directory created by the elevated shell.
const warpSetupShell = `set -eu
umask 077
work=$(/usr/bin/mktemp -d /private/tmp/quartet-warp-setup.XXXXXX)
trap '/bin/rm -f "$work/warp-manager"; /bin/rmdir "$work"' EXIT
printf '%s' "$1" >"$work/warp-manager"
/bin/sh "$work/warp-manager" setup "$2"
`

const warpSetupAppleScript = `on run argv
    set setupCommand to "/bin/sh -c " & quoted form of (item 1 of argv) & " quartet-warp-setup " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv)
    do shell script setupCommand with prompt "Quartet needs administrator approval to manage Cloudflare WARP." with administrator privileges
end run`

func canAuthorizeWarpManager(ctx context.Context) bool {
	uid := os.Geteuid()
	if uid == 0 {
		return false
	}
	console, err := os.Stat("/dev/console")
	if err != nil || console.Sys().(*syscall.Stat_t).Uid != uint32(uid) {
		return false
	}
	session, err := runWarpCommand(ctx, "/bin/launchctl", "managername")
	return err == nil && session == "Aqua"
}

func authorizeWarpManager(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if !canAuthorizeWarpManager(ctx) {
		return errWarpAuthorizationUnavailable
	}
	account, err := user.LookupId(strconv.Itoa(os.Geteuid()))
	if err != nil {
		return fmt.Errorf("look up the Quartet backend account: %w", err)
	}
	output, err := runWarpCommand(ctx, "/usr/bin/osascript", "-e", warpSetupAppleScript, warpSetupShell, scripts.WarpManager, account.Username)
	if err != nil {
		if ctx.Err() != nil {
			err = fmt.Errorf("%w: %w", ctx.Err(), err)
		}
		return warpCommandError("authorize the Quartet WARP manager", output, err)
	}
	return nil
}
