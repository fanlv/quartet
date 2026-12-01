#!/bin/sh
set -eu

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077

manager_dir=/etc/quartet
manager="$manager_dir/warp-manager"
sudo_rule=/etc/sudoers.d/quartet-warp
os=$(uname -s)

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

check_platform() {
    case "$os" in
        Darwin) ;;
        Linux) command -v apt-get >/dev/null && command -v dpkg-query >/dev/null ||
            fail "The Quartet WARP manager requires an APT-based Linux distribution." ;;
        *) fail "The Quartet WARP manager requires macOS or APT-based Linux." ;;
    esac
}

setup() {
    [ "$#" -eq 1 ] || fail "Usage: sudo /bin/sh scripts/warp-manager.sh setup BACKEND_USER"
    case "$1" in
        ''|[!a-zA-Z_]*|*[!a-zA-Z0-9_-]*) fail "Enter the local account running Quartet." ;;
    esac
    account_uid=$(id -u "$1") || fail "The configured Quartet account does not exist."
    [ "$account_uid" -ne 0 ] || fail "Authorize the non-root account running Quartet."
    [ -d /etc/sudoers.d ] || fail "Enable /etc/sudoers.d in the host sudo policy first."
    install -d -m 0755 "$manager_dir"
    rules=$(mktemp "$manager_dir/sudoers.XXXXXX")
    trap 'unlink "$rules"' EXIT
    printf '#%s ALL=(root) NOPASSWD: %s check, %s install, %s update, %s uninstall\n' \
        "$account_uid" "$manager" "$manager" "$manager" "$manager" >"$rules"
    chmod 0440 "$rules"
    visudo -cf "$rules" >/dev/null
    if [ "$0" != "$manager" ]; then
        next_manager=$(mktemp "$manager_dir/manager.XXXXXX")
        install -m 0755 "$0" "$next_manager"
        mv -f "$next_manager" "$manager"
    fi
    install -m 0440 "$rules" "$sudo_rule"
    if ! sudo -n -u "$1" -- /usr/bin/sudo -n -- "$manager" check; then
        fail "The host sudo policy did not authorize the Quartet account. Check the /etc/sudoers.d include."
    fi
}

installed_linux() {
    [ "$(dpkg-query -W -f='${db:Status-Status}' cloudflare-warp 2>/dev/null || true)" = installed ]
}

prepare_apt() {
    case "$(. /etc/os-release && printf '%s' "${ID:-}")" in
        ubuntu|debian) ;;
        *) fail "Quartet-managed WARP packages currently support Ubuntu and Debian." ;;
    esac
    codename=$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")
    case "$codename" in
        ''|*[!a-z]*) fail "Could not identify the Linux release codename." ;;
    esac
    if grep -Eq 'https://pkg\.cloudflareclient\.com(/|[[:space:]]|$)' /etc/apt/sources.list \
        /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources 2>/dev/null; then
        return
    fi
    command -v gpg >/dev/null || fail "Install GnuPG to configure the Cloudflare APT signing key."
    curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 60 \
        https://pkg.cloudflareclient.com/pubkey.gpg -o "$work/cloudflare.asc"
    gpg --batch --yes --dearmor --output "$work/cloudflare.gpg" "$work/cloudflare.asc"
    install -m 0644 "$work/cloudflare.gpg" /usr/share/keyrings/quartet-cloudflare-warp.gpg
    printf 'deb [signed-by=/usr/share/keyrings/quartet-cloudflare-warp.gpg] https://pkg.cloudflareclient.com/ %s main\n' \
        "$codename" >"$work/cloudflare.list"
    install -m 0644 "$work/cloudflare.list" /etc/apt/sources.list.d/quartet-cloudflare-warp.list
}

manage_linux() {
    export DEBIAN_FRONTEND=noninteractive
    case "$operation" in
        install)
            installed_linux && return 0
            prepare_apt
            apt-get update
            apt-get install -y cloudflare-warp
            ;;
        update)
            installed_linux || fail "Install cloudflare-warp before updating it."
            prepare_apt
            apt-get update
            apt-get install -y --only-upgrade cloudflare-warp
            ;;
        uninstall)
            installed_linux || fail "The cloudflare-warp package is not installed."
            apt-get remove -y cloudflare-warp
            ;;
    esac
}

manage_macos() {
    app='/Applications/Cloudflare WARP.app'
    case "$operation" in
        install) [ ! -d "$app" ] || return 0 ;;
        update|uninstall) [ -d "$app" ] || fail "Cloudflare WARP is not installed." ;;
    esac
    if [ "$operation" = uninstall ]; then
        [ "$(stat -f '%u' "$app")" = 0 ] || fail "The installed Cloudflare application is not owned by root."
        codesign --verify --deep --strict \
            -R='anchor apple generic and certificate leaf[subject.OU] = "68WVV388M8"' "$app"
        cd "$app/Contents/Resources"
        ./uninstall.sh -f
        return
    fi
    package="$work/Cloudflare_WARP.pkg"
    curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 900 \
        https://downloads.cloudflareclient.com/v1/download/macos/ga -o "$package"
    pkgutil --check-signature "$package" >"$work/signature"
    if ! grep -F '1. Developer ID Installer: Cloudflare Inc. (68WVV388M8)' "$work/signature" >/dev/null; then
        cat "$work/signature" >&2
        fail "The package does not have the expected Cloudflare Developer ID signature."
    fi
    spctl --assess --type install --verbose "$package"
    installer -pkg "$package" -target /
}

[ "$(id -u)" -eq 0 ] || fail "The Quartet WARP manager must be run through the authorized host sudo policy."
check_platform
operation=${1:-}
case "$operation" in
    setup) shift; setup "$@"; exit ;;
    check) [ "$#" -eq 1 ]; exit ;;
    install|update|uninstall)
        [ "$#" -eq 1 ] || fail "Unexpected management arguments."
        lock="$manager_dir/warp.lock"
        case "$os" in
            Darwin) exec lockf -k -t 0 "$lock" "$manager" run "$operation" ;;
            Linux) exec flock -n "$lock" "$manager" run "$operation" ;;
        esac
        ;;
    run)
        [ "$#" -eq 2 ] || fail "Unexpected management arguments."
        operation=$2
        case "$operation" in
            install|update|uninstall) ;;
            *) fail "Unknown Quartet WARP management operation." ;;
        esac
        ;;
    *) fail "Unknown Quartet WARP management operation." ;;
esac

cd /
work=$(mktemp -d "$manager_dir/warp.XXXXXX")
trap 'find "$work" -type f -exec unlink {} \; && rmdir "$work"' EXIT
case "$os" in
    Darwin) manage_macos ;;
    Linux) manage_linux ;;
esac
