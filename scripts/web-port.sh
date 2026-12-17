#!/bin/sh
# Print the default Web port for startup, status, and watchdog commands.

trim() {
    printf '%s\n' "$1" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'
}

case "$(trim "${SOPHIA_ENABLE_HTTPS-${QUARTET_ENABLE_HTTPS:-}}" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes) ;;
    *)
        echo 8090
        exit 0
        ;;
esac

certs_dir=$(trim "${SOPHIA_CERTS_DIR-${QUARTET_CERTS_DIR:-}}")
local_memory=$(trim "${LOCAL_MEMORY:-}")
if [ -z "$certs_dir" ] && [ -n "$local_memory" ]; then
    certs_dir="$local_memory/apps/fanlv.fun"
fi

if [ -n "$certs_dir" ] && [ -f "$certs_dir/cert.pem" ] && [ -f "$certs_dir/key.pem" ]; then
    echo 443
else
    echo 8090
fi
