#!/bin/bash
# Headless Flowcode: virtual X display, then the app (stdin stays attached so
# typing "pair" on `docker attach` prints a fresh pairing ticket).
set -e
cfg="$HOME/.config/com.maxmoffa.flowcode"
mkdir -p "$cfg" "$HOME/.local/share"
[ -f "$cfg/headless.json" ] || echo '{"shell":"bash"}' > "$cfg/headless.json"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-flowcode}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
exec xvfb-run -a -s "-screen 0 1280x800x24" dbus-run-session -- flowcode "$@"
