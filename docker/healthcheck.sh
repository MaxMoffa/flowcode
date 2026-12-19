#!/bin/sh
# The container is healthy when the host answers /health on the port it listens on.
port="${FLOW_PORT:-${FLOWCODE_MCP_HTTP_ADDR##*:}}"
if [ -z "$port" ]; then
  if [ -n "$FLOW_SPACE_KEY" ]; then port=3070; else port=7777; fi
fi
exec curl -fsS -o /dev/null "http://127.0.0.1:$port/health"
