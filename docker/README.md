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

## Log the agents in
```
docker compose exec flowcode-host claude          # follow the login prompt
docker compose exec flowcode-host codex login --device-auth
```
Credentials land in the `flowcode-home` volume (`~/.claude`, `~/.codex`).

## Sandbox model
One container, one directory per task under `/work` (bind-mounted to `./work`).
Agents may run unattended inside the container; isolation is the container only.
Headless settings: `~/.config/com.maxmoffa.flowcode/headless.json`
(shell, tools, acpV2).

## Security
Anyone who can read the volume or reach the paired devices can use the agent
credentials stored there. Do not share the volume or the pairing logs.
Optional limits: `mem_limit` / `cpus` in `docker-compose.yml`.
