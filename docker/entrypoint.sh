#!/bin/bash
# Headless Flowcode: virtual X display, then the app (stdin stays attached so
# typing "pair" or "user add <name>" on `docker attach` reaches the host).
set -e

# Started as root (the image's default): make the volumes belong to the app's user, then drop to it.
# The user is uid 568 (the one Flow OS spaces run as); PUID/PGID run it as another, e.g. PUID=1000 for a
# volume made by an older image. Started as another user (`--user`), none of this applies.
#
# The host keeps CAP_SETUID/SETGID/CHOWN/DAC_OVERRIDE/FOWNER/KILL (ambient) instead of dropping everything: it makes
# the Linux account of each Flowcode user (useradd), starts their shells and agents as their uid (setpriv), and
# reads their homes through its path guard. Everything it starts for a user has no capability left.
if [ "$(id -u)" = 0 ]; then
  uid="${PUID:-568}"
  gid="${PGID:-$uid}"
  case "$uid$gid" in *[!0-9]*) echo "PUID and PGID must be numbers" >&2; exit 1 ;; esac
  if [ "$uid" = 0 ]; then echo "PUID=0 would run the app as root: refused" >&2; exit 1; fi
  [ "$(id -g flowcode)" = "$gid" ] || groupmod -o -g "$gid" flowcode
  [ "$(id -u flowcode)" = "$uid" ] || usermod -o -u "$uid" -g "$gid" flowcode
  # Only what is not already theirs: a volume that is, costs one stat, not a walk through every file. The homes of
  # the accounts under /home are the host's to hand out (it chowns them), and /work (an older host's) too.
  mkdir -p /home/flowcode
  for dir in /home/flowcode /data /config; do
    [ -d "$dir" ] || continue
    [ "$(stat -c %u "$dir")" = "$uid" ] || chown -R "$uid:$gid" "$dir"
  done
  # The accounts' homes are private (0700, made by the host); this one holds the host's own state and the agent
  # adapters they run, so it may be entered but not listed.
  chmod 0755 /home
  chmod 0711 /home/flowcode
  # The shared agent install (Settings > Agents, admin only): the app writes it, every account runs it.
  agents="${FLOWCODE_AGENTS_DIR:-/home/.flowcode-agents}"
  install -d -o "$uid" -g "$gid" -m 0755 "$agents" 2>/dev/null || echo "entrypoint: $agents could not be made: shared agent install unavailable" >&2
  caps="+setuid,+setgid,+chown,+dac_override,+fowner,+kill"
  # A container started with fewer capabilities (some NAS platforms) cannot grant them: the host then still runs,
  # without accounts' Linux users (it says so in the log).
  if setpriv --reuid="$uid" --regid="$gid" --init-groups --inh-caps="$caps" --ambient-caps="$caps" true 2>/dev/null; then
    exec setpriv --reuid="$uid" --regid="$gid" --init-groups --inh-caps="$caps" --ambient-caps="$caps" env HOME=/home/flowcode "$0" "$@"
  fi
  echo "entrypoint: capabilities ($caps) are not available: accounts cannot be made. Allow them with cap_add." >&2
  exec setpriv --reuid="$uid" --regid="$gid" --init-groups env HOME=/home/flowcode "$0" "$@"
fi

# Files the app makes (the shared agent install above all) must be readable by every account.
umask 022
cfg="$HOME/.config/com.maxmoffa.flowcode"
mkdir -p "$cfg" "$HOME/.local/share"
[ -f "$cfg/headless.json" ] || echo '{"shell":"bash"}' > "$cfg/headless.json"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-flowcode}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
exec xvfb-run -a -s "-screen 0 1280x800x24" dbus-run-session -- flowcode "$@"
