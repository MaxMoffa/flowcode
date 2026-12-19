#!/bin/bash
# Headless Flowcode: virtual X display, then the app (stdin stays attached so
# typing "pair" on `docker attach` prints a fresh pairing ticket).
set -e

# Started as root (the image's default): make the volumes belong to the app's user, then drop to it.
# The user is uid 568 (the one Flow OS spaces run as); PUID/PGID run it as another, e.g. PUID=1000 for a
# volume made by an older image. Started as another user (`--user`), none of this applies.
if [ "$(id -u)" = 0 ]; then
  uid="${PUID:-568}"
  gid="${PGID:-$uid}"
  case "$uid$gid" in *[!0-9]*) echo "PUID and PGID must be numbers" >&2; exit 1 ;; esac
  if [ "$uid" = 0 ]; then echo "PUID=0 would run the app as root: refused" >&2; exit 1; fi
  [ "$(id -g flowcode)" = "$gid" ] || groupmod -o -g "$gid" flowcode
  [ "$(id -u flowcode)" = "$uid" ] || usermod -o -u "$uid" -g "$gid" flowcode
  # Only what is not already theirs: a volume that is, costs one stat, not a walk through every file.
  for dir in /home/flowcode /work /data /config; do
    [ -d "$dir" ] || continue
    [ "$(stat -c %u "$dir")" = "$uid" ] || chown -R "$uid:$gid" "$dir"
  done
  exec setpriv --reuid="$uid" --regid="$gid" --init-groups env HOME=/home/flowcode "$0" "$@"
fi

cfg="$HOME/.config/com.maxmoffa.flowcode"
mkdir -p "$cfg" "$HOME/.local/share"
[ -f "$cfg/headless.json" ] || echo '{"shell":"bash"}' > "$cfg/headless.json"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-flowcode}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
exec xvfb-run -a -s "-screen 0 1280x800x24" dbus-run-session -- flowcode "$@"
