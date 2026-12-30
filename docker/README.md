# Flowcode headless host (Docker)

Runs Flowcode with no window; the desktop app drives it as a remote PC over iroh.

## Build and run
```
cd docker
docker compose up -d --build        # AGENTS build arg: "claude codex" (default)
docker compose logs                 # ticket + code appear here
```
The log shows `Flowcode headless host ready - node <id>`, then
`Pairing ticket: flowcode://pair?t=...` and `Pairing code: ...`.

## Accounts
The host has accounts, each a Linux user of the container: its own uid, a private home `/home/<name>`
(projects in `~/progetti`), its own agent sign-ins (`~/.claude`, `~/.codex`...). Terminals, chats and agents run
as that uid, and every file a client touches through the host stays inside that home: users cannot see each
other's tabs, chats or files (an administrator included).

First run: open the web UI; with no account yet it asks for the machine name and the administrator. Or type on
the host's stdin (`docker attach flowcode-host`, detach with Ctrl-P Ctrl-Q):
```
user add <name> [admin]    # prints a temporary password, to be changed at the first login
user reset <name>          # new temporary password
user list
user disable <name>   /   user enable <name>
```
Name rule: `^[a-z][a-z0-9_-]{1,31}$`, not a system name (`root`, `flowcode`, ...). The list is `users.json` in
`~/.config/com.maxmoffa.flowcode` (argon2id hashes, readable by the host only); the Linux users are made again
at every start from it, since `/etc/passwd` is not in the volume. The host name is `FLOWCODE_HOST_NAME`, else
`"name"` in `headless.json`, else what the first run asked, else the container's host name (unless it is a
container id), else "Flowcode".

The container needs `cap_add: SETUID, SETGID, CHOWN, DAC_OVERRIDE, FOWNER, KILL` (compose has them): the host keeps
them as ambient capabilities to make users and start their processes; everything it starts for a user has none
and no new privileges. Without them the host still runs, but cannot make accounts.

## Pair
Desktop app: connect to PC, paste the ticket and the code. Pairing is auto-accepted (the code is single use,
valid 5 minutes, visible only in the logs) and makes a device of the **first administrator**. A user gets their
own code in the web UI (account menu, "Collega app desktop"): the device is then theirs, and the desktop opens
in their home. Without a code the desktop can also log in with the account name and password.
Pairing again: `docker attach flowcode-host`, type `pair` + Enter, or restart with `FLOWCODE_PAIR=1`.

## Your own relay
The desktop and the phone reach the host through iroh's public relays when no direct connection is possible. To use
your own (see [relay/README.md](relay/README.md)), give the host the link the relay prints:
```yaml
environment:
  FLOWCODE_RELAY: "flowcode://relay?t=..."
```
or type on the host's stdin (`docker attach flowcode-host`, detach with Ctrl-P Ctrl-Q):
```
relay <link>    # use this relay
relay public    # back to the public relays, at once
relay status    # which relay is in use, and how many devices know the coming one
relay now       # move without waiting for the devices that do not know it yet
```
The host moves to a new relay only once every paired device has stored it (with no devices, at once). The choice is
saved in the volume: removing `FLOWCODE_RELAY` does not undo it, `relay public` does. While the variable is set it
is applied again at every start. Unlike the desktop's settings, the host does not try the relay first: check it with
`relay status` and the relay's logs. The link contains the relay's token: treat it like a password.

## Web UI
Open `http://localhost:7777/` in a browser: the desktop Flowcode UI, already connected to the container
(its terminals, chats, files, history) of the account you log in as, with no pairing. Uploads, links to dev servers
and chat pages work through the same port (`/upload`, `/t/...`); pages that the desktop would show in
its in-app browser open in a new browser tab. Not available yet from the browser: dictation, plugin views.

**Login:** the page asks for an account (cookie `flowcode_user`, HttpOnly, SameSite=Lax, Secure behind HTTPS with
`X-Forwarded-Proto`); 5 wrong logins block that address and that account for a minute. Over plain HTTP the
password travels in the clear: keep the port on `127.0.0.1` (compose default) or a Tailscale address, never on a public
interface. Host names other than IPs, `localhost`, single-label names and `*.ts.net` are refused; add
your own with `FLOWCODE_WEB_HOSTS=nas.lan,other.name`. Disable the UI with `FLOWCODE_WEB=0` or
`"web": false` in `headless.json` (MCP keeps working).

## Log the agents in
Each account signs in on its own, from the web UI: pick the agent next to "Open chat" and choose "Sign in", or go to
Settings > Agents. Running `claude` in one of the account's terminals works too. Credentials land in that account's
home (`~/.claude`, `~/.codex`).

Don't use `docker compose exec flowcode-host claude`: it runs as root, so no account gets the credentials and files
owned by root are left in the volume.

## A chat does not open
The tab says why, and the host's log has the details:
```
docker compose logs flowcode-host 2>&1 | grep -E "headless:|chat:|acp adapter|entrypoint" | tail -50
```

## Agents
The agent CLIs are installed once for the whole host, in `/home/.flowcode-agents` (on the `/home` volume, so image
updates keep it; `FLOWCODE_AGENTS_DIR` moves it). Its `bin` comes first on every account's PATH, ahead of the
`claude` and `codex` the image ships (`AGENTS` build argument), which stay as a fallback.

- An administrator installs, updates and removes agents from Settings > Agents (`npm install -g --prefix` for the
  npm ones; Vibe needs `uv` on the server, otherwise Settings says so). Installs run as the app user, never as an account.
- Everybody uses the same binaries, but each account signs in on its own (`~/.claude`, `~/.codex`...) and runs
  them under its own uid. Claude Code's self-updater is off for accounts (`DISABLE_AUTOUPDATER=1`).
- A running agent keeps its old files while it is updated; new chats and terminals get the new version.

## Sandbox model
One container; one Linux user per account with a private home. MCP tasks (below) run as the first administrator,
in folders under its `~/progetti/mcp-sandboxes`. Agents may run unattended inside the container; between accounts
the isolation is the uid and the path guard, between the container and the host it is Docker's.
Headless settings: `~/.config/com.maxmoffa.flowcode/headless.json`
(shell, tools, permissions).

## MCP for other agents
The host also serves an MCP server (streamable HTTP, JSON responses) so another agent -- Claude Code
on your laptop, say -- can borrow this one's agents and their accounts. Tools: `list_agents`,
`create_sandbox` (optionally cloning a git repo), `list_sandboxes`, `destroy_sandbox`, `delegate_task`,
`get_task_result` (can wait up to 10 min), `send_message`, `cancel_task`, `close_task`, `read_file`,
`write_file`, `list_files`. A sandbox is a folder directly under the sandbox root (the first administrator's `~/progetti/mcp-sandboxes`); the file tools are confined
to it. Delegated tasks also show up as chat tabs in a connected desktop app.

Administrators manage it from **Settings > Server** in the web UI: turn it off and on, see, copy and
regenerate the token, copy the line that connects a client, choose how permission requests are answered
and delete sandboxes.

The token is also printed in the log at start (`docker compose logs | grep MCP`) and kept in the volume
at `~/.config/com.maxmoffa.flowcode/headless-mcp.token`; set `FLOWCODE_MCP_HTTP_TOKEN` to fix it (it then
cannot be regenerated from Settings). Claude Code takes it with:
```
claude mcp add --transport http flowcode-host http://localhost:7777/mcp --header "Authorization: Bearer <token>"
```
Compose publishes the port on the host's `127.0.0.1` only. On a remote VPS, tunnel it
(`ssh -L 7777:localhost:7777 user@vps`) or put both machines on Tailscale and publish on the
Tailscale address; do not expose it on a public interface.

Settings: `FLOWCODE_MCP_HTTP_ADDR` (default `0.0.0.0:7777` inside the container), `FLOWCODE_SANDBOX_ROOT`
(default the first administrator's `~/progetti/mcp-sandboxes`). In `headless.json`, `"mcp": false` turns
`/mcp` off (it answers 404; on by default, and always on with a space key), and `"permissions"` is `"auto"`
(default: unattended agents get every permission request allowed) or `"ask"` (left pending until someone
answers it in Flowcode). Both apply without a restart.

**Security:** the token gives full control of the agents, their signed-in accounts and everything
they can run inside the container. Treat it like a password and keep the port off public networks.

The tools are named `flowcode_<name>` (`flowcode_delegate_task`, ...), each marked read-only or not
(`annotations.readOnlyHint`). The old names (`delegate_task`, ...) still work as deprecated aliases but
are no longer listed.

## As a Flow OS space
Set `FLOW_SPACE_KEY` (the key Flow issues when you add the space) and the host answers the space
contract: `GET /health` and `GET /flow/manifest` are open; `/flow/search` and `/flow/resolve` (chats, open
tabs and recent folders; never file contents or terminal output) and everything else need
`Authorization: Bearer <key>`. The key is also the MCP bearer, and nothing secret is printed in the log.
The port becomes 3070 (`FLOW_PORT` picks another; without either it stays 7777). In a browser, open
`http://host:3070/?key=<key>` once: it sets an HttpOnly cookie and redirects to `/` without the key.
The space key stands for the first administrator on the web UI. Without `FLOW_SPACE_KEY` the web UI uses the accounts above and `/mcp` the token of the section above.

Also behind the key: `/flow/cards` (widgets "Agenti attivi", "Sessioni recenti", "Limiti e uso"; none for
the Android launcher), `/flow/signals` (+ `/flow/signals/catalog`: an agent waits for a permission, usage
limit reached, `call_user`, a chat ended in error) and `/flow/needs` (a pending permission request, with
`allow` / `deny` buttons as `POST /flow/needs/<id>/<action>`). The buttons answer the request through the
same code as the chat's own permission card, and only ever pick the one-time options.
**Needs only appear when `headless.json` has `"permissions": "ask"`.** With the default `"auto"` the host
allows every request itself, so nothing waits and the list stays empty (signals for limits, `call_user` and
errors still work). The usage widget shows the quotas a web UI page published; a host with no page open has
none and says so.

Other variables: `FLOW_NAME` (node name), `FLOW_VERSION` (the image sets it), `FLOW_HOME_URL`;
`FLOW_DATA=/data` and `FLOW_CONFIG=/config` are read but the host still keeps its data in the home volume.
The image runs as uid 568. A volume made for the old uid 1000 is handed over (`chown`) at start; set
`PUID=1000` (and `PGID`) to keep running as 1000. `docker run --user 568` skips that step.

## Upgrading from an image without accounts
Mount a volume at `/home` (compose does) and keep the old ones at `/home/flowcode` and `/work` for the first start
(`docker run -v old-home:/home/flowcode -v old-work:/work -v new-home:/home ...`). When the administrator is created,
the sign-ins and histories of the old home (`~/.claude`, `~/.codex`, `.ssh`, `.gitconfig`...) move into theirs and
every folder of `/work` gets a link in `~/progetti` (the folders stay in `/work`, so chats that name `/work/<x>` keep
working; keep that mount). Devices paired before become the administrator's. Done once; nothing is overwritten.

## Security
Anyone who can read the volume or reach the paired devices can use the agent
credentials stored there. Do not share the volume or the pairing logs.
Optional limits: `mem_limit` / `cpus` in `docker-compose.yml`.
