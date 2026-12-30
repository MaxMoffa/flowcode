#!/bin/sh
# Writes the iroh relay's config from the environment, prints the Flowcode link, starts the relay.
set -eu
export LC_ALL=C

# Overridable to try the script outside the image.
DATA_DIR=${RELAY_DATA_DIR:-/data}
RELAY_BIN=${RELAY_BIN:-/iroh-relay}

die() {
    echo "flowcode-relay: $*" >&2
    exit 1
}

case ${RELAY_BEHIND_PROXY:-0} in
    1) proxy=1 ;;
    0) proxy=0 ;;
    *) die "RELAY_BEHIND_PROXY must be 1 or 0" ;;
esac

http_port=${RELAY_HTTP_PORT:-3340}
case $http_port in
    *[!0-9]* | ??????*) die "RELAY_HTTP_PORT must be a port number" ;;
esac
[ "$http_port" -ge 1 ] && [ "$http_port" -le 65535 ] || die "RELAY_HTTP_PORT must be a port number"

# With TLS the plain port only serves the captive portal check, and /healthz is on 443 (no certificate at first).
if [ "${1:-}" = healthcheck ]; then
    if [ "$proxy" = 1 ]; then url="http://127.0.0.1:$http_port/healthz"; else url="http://127.0.0.1:80/generate_204"; fi
    exec wget -q -O /dev/null "$url"
fi

host=${RELAY_HOST:-}
[ -n "$host" ] || die "RELAY_HOST is required: the DNS name of this relay, e.g. relay.example.org"
case $host in
    *[!A-Za-z0-9.-]* | .* | *. | -* | *- | *..* | *.-* | *-.*)
        die "RELAY_HOST must be a bare host name (no https://, port or path), e.g. relay.example.org" ;;
esac
[ "${#host}" -le 253 ] || die "RELAY_HOST is too long"

email=${ACME_EMAIL:-}
if [ "$proxy" = 0 ]; then
    [ -n "$email" ] || die "ACME_EMAIL is required for the Let's Encrypt certificate (or set RELAY_BEHIND_PROXY=1)"
    case $email in
        *[!A-Za-z0-9._%+@-]* | *@*@* | @* | *@) die "ACME_EMAIL is not an email address" ;;
        *@*) ;;
        *) die "ACME_EMAIL is not an email address" ;;
    esac
fi

# Only characters that cannot break the TOML, the JSON or the Authorization header.
check_token() {
    case $1 in
        '' | *[!A-Za-z0-9._~+/=-]*) die "$2 may only contain letters, digits and . _ ~ + / = -" ;;
    esac
}

umask 077
mkdir -p "$DATA_DIR/certs" 2>/dev/null && [ -w "$DATA_DIR" ] ||
    die "$DATA_DIR is not writable by uid $(id -u) (for a bind mount: chown -R 10001:10001 <folder>)"

token=${RELAY_TOKEN:-}
if [ -n "$token" ]; then
    check_token "$token" RELAY_TOKEN
else
    if [ ! -s "$DATA_DIR/token" ]; then
        new=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
        [ "${#new}" -eq 64 ] || die "cannot generate a token from /dev/urandom"
        printf '%s\n' "$new" > "$DATA_DIR/token.tmp"
        mv -f "$DATA_DIR/token.tmp" "$DATA_DIR/token"
    fi
    token=$(cat "$DATA_DIR/token")
    check_token "$token" "$DATA_DIR/token"
fi

config="$DATA_DIR/relay.toml"
rm -f "$config.tmp"
{
    echo 'enable_relay = true'
    echo 'enable_metrics = false'
    if [ "$proxy" = 1 ]; then
        printf 'http_bind_addr = "[::]:%s"\n' "$http_port"
        echo 'enable_quic_addr_discovery = false'
    else
        echo 'http_bind_addr = "[::]:80"'
        echo 'enable_quic_addr_discovery = true'
    fi
    printf 'access.shared_token = ["%s"]\n' "$token"
    if [ "$proxy" = 0 ]; then
        echo
        echo '[tls]'
        printf 'hostname = "%s"\n' "$host"
        echo 'cert_mode = "LetsEncrypt"'
        printf 'cert_dir = "%s/certs"\n' "$DATA_DIR"
        printf 'contact = "%s"\n' "$email"
        echo 'prod_tls = true'
    fi
} > "$config.tmp"
mv -f "$config.tmp" "$config"

if [ "$proxy" = 1 ]; then udp=false; else udp=true; fi
json=$(printf '{"url":"https://%s","token":"%s","udp":%s}' "$host" "$token" "$udp")
link="flowcode://relay?t=$(printf '%s' "$json" | base64 | tr -d '=\n' | tr '+/' '-_')"

echo "Flowcode relay for https://$host"
[ "$proxy" = 0 ] || echo "Behind a proxy: plain HTTP on port $http_port; the proxy must serve https://$host"
echo "Paste this link in Flowcode (Settings > Remote access > Relay)."
echo "WARNING: it contains the relay's access token. Do not share it or these logs."
echo
echo "$link"
echo

# It would replace the token of the config, and of the link above.
unset IROH_RELAY_ACCESS_TOKEN
exec "$RELAY_BIN" --config-path "$config"
