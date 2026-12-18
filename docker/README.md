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

## Pair
Desktop app: connect to PC, paste the ticket and the code. Pairing is
auto-accepted (the code is single use, valid 5 minutes, visible only in the logs).
Pairing again: `docker attach flowcode-host`, type `pair` + Enter (detach with
Ctrl-P Ctrl-Q), or restart with `FLOWCODE_PAIR=1` in the environment.

## Web UI
Open `http://localhost:7777/` in a browser: the desktop Flowcode UI, already connected to the container
(its terminals, chats, files, history), with no pairing and no login. Uploads, links to dev servers
and chat pages work through the same port (`/upload`, `/t/...`); pages that the desktop would show in
its in-app browser open in a new browser tab. Not available yet from the browser: dictation, plugin views.

**No authentication, by design:** anyone who can reach the port controls the agents and a shell in the
container. Keep the port on `127.0.0.1` (compose default) or a Tailscale address, never on a public
interface. Host names other than IPs, `localhost`, single-label names and `*.ts.net` are refused; add
your own with `FLOWCODE_WEB_HOSTS=nas.lan,other.name`. Disable the UI with `FLOWCODE_WEB=0` or
`"web": false` in `headless.json` (MCP keeps working).

## Log the agents in
```
docker compose exec flowcode-host claude          # follow the login prompt
docker compose exec flowcode-host codex login --device-auth
```
Credentials land in the `flowcode-home` volume (`~/.claude`, `~/.codex`).

## Sandbox model
One container, one directory per task under `/work` (the `flowcode-work` volume).
Agents may run unattended inside the container; isolation is the container only.
Headless settings: `~/.config/com.maxmoffa.flowcode/headless.json`
(shell, tools, acpV2, permissions).

## MCP for other agents
The host also serves an MCP server (streamable HTTP, JSON responses) so another agent -- Claude Code
on your laptop, say -- can borrow this one's agents and their accounts. Tools: `list_agents`,
`create_sandbox` (optionally cloning a git repo), `list_sandboxes`, `destroy_sandbox`, `delegate_task`,
`get_task_result` (can wait up to 10 min), `send_message`, `cancel_task`, `close_task`, `read_file`,
`write_file`, `list_files`. A sandbox is a folder directly under `/work`; the file tools are confined
to it. Delegated tasks also show up as chat tabs in a connected desktop app.

The token is printed in the log at start (`docker compose logs | grep MCP`) and kept in the volume at
`~/.config/com.maxmoffa.flowcode/headless-mcp.token`; set `FLOWCODE_MCP_HTTP_TOKEN` to choose it.
Add the server to Claude Code with the line from the log:
```
claude mcp add --transport http flowcode-host http://localhost:7777/mcp --header "Authorization: Bearer <token>"
```
Compose publishes the port on the host's `127.0.0.1` only. On a remote VPS, tunnel it
(`ssh -L 7777:localhost:7777 user@vps`) or put both machines on Tailscale and publish on the
Tailscale address; do not expose it on a public interface.

Settings: `FLOWCODE_MCP_HTTP_ADDR` (default `0.0.0.0:7777` inside the container), `FLOWCODE_SANDBOX_ROOT`
(default `/work`). `headless.json` gets `"permissions": "auto"` (default: unattended agents get every
permission request allowed) or `"ask"` (left pending; answer it from a connected desktop app).

**Security:** the token gives full control of the agents, their signed-in accounts and everything
they can run inside the container. Treat it like a password and keep the port off public networks.

## Security
Anyone who can read the volume or reach the paired devices can use the agent
credentials stored there. Do not share the volume or the pairing logs.
Optional limits: `mem_limit` / `cpus` in `docker-compose.yml`.
