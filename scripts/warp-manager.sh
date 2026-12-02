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

report_progress() {
    printf 'quartet-warp-progress %s %s %s\n' "$1" "${2:-0}" "${3:-0}"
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
            report_progress installing
            apt-get install -y cloudflare-warp
            ;;
        update)
            installed_linux || fail "Install cloudflare-warp before updating it."
            prepare_apt
            apt-get update
            report_progress installing
            apt-get install -y --only-upgrade cloudflare-warp
            ;;
        uninstall)
            installed_linux || fail "The cloudflare-warp package is not installed."
            apt-get remove -y cloudflare-warp
            ;;
    esac
}

read_macos_response() {
    IFS=' ' read -r response_status response_start response_total response_tag <<EOF
$(awk '
    BEGIN { start = -1; tag = "-" }
    /^HTTP\// { status = $2 + 0; start = -1; end = -1; size = 0; total = 0; tag = "-"; closed = 0; next }
    { sub(/\r$/, "") }
    /^$/ { closed = 1; next }
    closed { next }
    tolower($1) == "content-length:" && $2 ~ /^[0-9]+$/ { size = $2 }
    tolower($1) == "etag:" && $2 ~ /^"[A-Za-z0-9._:-]+"$/ && NF == 2 { tag = $2 }
    tolower($1) == "content-range:" && $2 == "bytes" && $3 ~ /^[0-9]+-[0-9]+\/[0-9]+$/ {
        split($3, range, /[-\/]/)
        start = range[1]; end = range[2]; total = range[3]
    }
    END {
        if (status == 200) total = size
        else if (status != 206 || start < 0 || start > end || end + 1 != total || (size && size != total - start)) total = 0
        printf "%.0f %.0f %.0f %s\n", closed ? status : 0, start, total, tag
    }
' "$1")
EOF
}

watch_download_cancel() {
    (
        if IFS= read -r command <&3 && [ "$command" = cancel ]; then
            : >"$work/cancel"
        fi
    ) &
    cancel_pid=$!
}

stop_download_watch() {
    if [ -n "$cancel_pid" ]; then
        kill "$cancel_pid" 2>/dev/null || true
        wait "$cancel_pid" 2>/dev/null || true
        cancel_pid=
    fi
}

read_macos_progress() {
    read_macos_response "$headers"
    base=-1
    case "$response_status" in
        200) base=0 ;;
        206)
            if [ "$offset" -gt 0 ] && [ "$response_start" -eq "$offset" ] &&
                [ "$response_total" -eq "$cached_total" ] && [ "$response_tag" = "$cached_tag" ]; then
                base=$offset
            fi
            ;;
    esac
    received=0
    if [ -f "$payload" ]; then received=$(stat -f '%z' "$payload"); fi
}

transfer_macos_package() {
    rm -f "$headers" "$payload"
    : >"$headers"
    report_progress download-ready "$offset" "$cached_total"
    curl -q -fsSL --proto '=https' --proto-redir '=https' \
        -H 'Accept-Encoding: identity' --dump-header "$headers" -o "$payload" "$@" \
        https://downloads.cloudflareclient.com/v1/download/macos/ga &
    download_pid=$!
    while kill -0 "$download_pid" 2>/dev/null; do
        if [ -f "$work/cancel" ]; then
            kill "$download_pid" 2>/dev/null || true
            break
        fi
        completed=$offset total=$cached_total
        if [ -s "$headers" ]; then
            read_macos_progress
            if [ "$base" -ge 0 ]; then
                completed=$((base + received)) total=$response_total
            elif [ "$response_status" = 206 ]; then
                kill "$download_pid" 2>/dev/null || true
                break
            fi
        fi
        # Keep detecting a closed backend pipe even before the server sends headers.
        report_progress downloading "$completed" "$total"
        sleep 1
    done
    transfer_result=0
    wait "$download_pid" || transfer_result=$?
    download_pid=
    read_macos_progress
}

download_macos_package() {
    cache="$manager_dir/warp-download"
    install -d -m 0700 "$cache"
    partial="$cache/Cloudflare_WARP.pkg.part"
    cache_metadata="$cache/metadata"
    payload="$work/download"
    headers="$work/headers"
    offset=0 cached_total=0 cached_tag=-
    if [ -s "$partial" ] && [ -s "$cache_metadata" ]; then
        IFS=' ' read -r saved_total saved_tag <"$cache_metadata"
        size=$(stat -f '%z' "$partial")
        if [ "$size" -lt "$saved_total" ]; then
            offset=$size cached_total=$saved_total cached_tag=$saved_tag
        fi
    fi

    watch_download_cancel 3<&0
    if [ "$offset" -gt 0 ]; then
        transfer_macos_package --range "$offset-" -H "If-Range: $cached_tag"
        if [ ! -f "$work/cancel" ] && [ "$base" -lt 0 ] && { [ "$response_status" = 416 ] || [ "$response_status" = 206 ]; }; then
            offset=0 cached_total=0
            transfer_macos_package
        fi
    else
        transfer_macos_package
    fi

    # Append only a response proven to match the retained prefix. A 200 response
    # already contains the whole file and can replace the prefix directly.
    if [ "$base" -ge 0 ] && [ "$received" -gt 0 ]; then
        if [ "$response_total" -gt 0 ] && [ "$((base + received))" -gt "$response_total" ]; then
            fail "Cloudflare returned more WARP package data than advertised."
        fi
        if [ "$base" -gt 0 ]; then
            cat "$payload" >>"$partial"
        elif [ "$transfer_result" -eq 0 ] || { [ "$response_tag" != - ] && [ "$response_total" -gt 0 ]; }; then
            rm -f "$cache_metadata"
            mv -f "$payload" "$partial"
            if [ "$response_tag" != - ] && [ "$response_total" -gt 0 ]; then
                printf '%s %s\n' "$response_total" "$response_tag" >"$work/metadata"
                mv -f "$work/metadata" "$cache_metadata"
            fi
        fi
    fi
    stop_download_watch
    if [ -f "$work/cancel" ]; then
        report_progress cancelled
        exit 0
    fi
    [ "$transfer_result" -eq 0 ] || return "$transfer_result"
    [ "$base" -ge 0 ] && [ "$received" -gt 0 ] || fail "Invalid WARP package download response."
    if [ "$response_total" -gt 0 ] && [ "$((base + received))" -ne "$response_total" ]; then
        fail "The WARP package download is incomplete."
    fi
    mv -f "$partial" "$package"
    rm -f "$cache_metadata"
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
    download_macos_package
    report_progress verifying
    pkgutil --check-signature "$package" >"$work/signature"
    if ! grep -F '1. Developer ID Installer: Cloudflare Inc. (68WVV388M8)' "$work/signature" >/dev/null; then
        cat "$work/signature" >&2
        fail "The package does not have the expected Cloudflare Developer ID signature."
    fi
    spctl --assess --type install --verbose "$package"
    report_progress installing
    installer -pkg "$package" -target /
}

[ "$(id -u)" -eq 0 ] || fail "The Quartet WARP manager must be run through the authorized host sudo policy."
check_platform
operation=${1:-}
case "$operation" in
    setup) shift; setup "$@"; exit ;;
    check) [ "$#" -eq 1 ]; printf '%s\n' quartet-warp-progress-v3; exit ;;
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
download_pid=
cancel_pid=
cleanup() {
    stop_download_watch
    if [ -n "$download_pid" ]; then
        kill "$download_pid" 2>/dev/null || true
        wait "$download_pid" 2>/dev/null || true
    fi
    find "$work" -type f -exec unlink {} \; && rmdir "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT PIPE TERM
case "$os" in
    Darwin) manage_macos ;;
    Linux) manage_linux ;;
esac
