# Flowcode relay (Docker)

Your own [iroh](https://iroh.computer) relay, for Flowcode's remote access (phone, other PC, headless host).
Devices connect directly when the networks allow it; when they do not, the traffic goes through a relay. By default
these are iroh's public ones; this container replaces them with one you run.

It is the official `n0computer/iroh-relay:v1.3.0` image (amd64, arm64) plus a script that writes its config and
prints the link to paste in Flowcode. Metrics are off.

## What the relay sees
- It **cannot** read the traffic: it is end-to-end encrypted between your devices, the relay forwards ciphertext.
- It **does** see who connects (node ids and IP addresses), when, between which node ids, and how much data passes.
- Only who has the access token can use it.

A relay of your own does not replace iroh's address lookup: devices still use it to find each other by node id.

## Requirements
- A server reachable from the internet (public IP), with Docker 20.10 or later.
- A DNS name pointing at it (`relay.example.org`).
- Open ports:
  - `443/tcp`: the relay. The Let's Encrypt check arrives here too, so nothing in front of it may terminate TLS.
  - `80/tcp`: captive portal check.
  - `7842/udp`: address discovery, which makes direct connections more likely.

Already have a web server on 80/443? Use the reverse proxy setup below.

## Start
```
cd docker/relay
cat > .env <<'END'
RELAY_HOST=relay.example.org
ACME_EMAIL=admin@example.org
END
docker compose up -d
docker compose logs      # the flowcode://relay?t=... link appears here
```
The certificate is asked for at start and kept in the volume with the token. The link contains the token:
treat it, and the logs, like a password.

| Variable | Meaning |
|---|---|
| `RELAY_HOST` | Required. Bare host name, no `https://`, port or path. |
| `ACME_EMAIL` | Required for Let's Encrypt. |
| `RELAY_TOKEN` | Optional. Letters, digits and `._~+/=-`. Empty: 32 random bytes, generated once into `/data/token`. |
| `RELAY_BEHIND_PROXY` | `1`: plain HTTP, a reverse proxy does TLS. |
| `RELAY_HTTP_PORT` | Port in proxy mode (default 3340). |
| `RUST_LOG` | Log level of the relay (default `warn`). |

The container runs as uid 10001. With a bind mount instead of the named volume: `chown -R 10001:10001 <folder>`.

## Use it in Flowcode
On the computer that is reached, paste the link in **Impostazioni › Accesso remoto › Relay**. Phones and other PCs
get the relay (and its token) from that computer; there is nothing to paste on them. New devices get it in the
pairing QR.

**The change waits for every device.** A device can only use a relay whose token it has, so the computer first
tells each paired device over the current connection, and moves once all of them have stored it. A device that is
never opened keeps the change pending: open Flowcode on it, remove it, or switch at once from the same settings
(a device that did not get the link may then need the backup, or a new pairing).

**Public relays as backup** (on by default): if your relay stays unreachable for about 20 seconds, the computer
uses iroh's public ones too, until yours answers again. Turn it off if traffic must never touch them; then, with
the relay down, devices that are not on the same network cannot reach the computer.

A headless host (Docker) has no settings page for this: give it `FLOWCODE_RELAY`, see [../README.md](../README.md).

## Changing the token
Set a new `RELAY_TOKEN` in `.env` and run `docker compose up -d`; or, for a generated one:
```
docker compose exec relay rm /data/token
docker compose restart
```
Then paste the new link from the logs. The old token stops working at once, and until the devices have the new
link they cannot use the relay: do it with the backup on, or with the devices on the computer's network.

## Behind a reverse proxy
The proxy does TLS on 443 and forwards to the relay's plain HTTP port. It must pass the **WebSocket upgrade**
(Caddy does by itself; with nginx set `Upgrade` / `Connection` headers and a long `proxy_read_timeout`).
Address discovery on UDP is not available in this mode (the link says so), so a few more connections go
through the relay instead of being direct.

`docker-compose.yml`:
```yaml
name: flowcode-relay
services:
  relay:
    image: ghcr.io/maxmoffa/flowcode-relay
    restart: unless-stopped
    environment:
      RELAY_HOST: relay.example.org
      RELAY_BEHIND_PROXY: "1"
    volumes:
      - relay-data:/data
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    read_only: true
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
volumes:
  relay-data:
  caddy-data:
```
`Caddyfile`:
```
relay.example.org {
    reverse_proxy relay:3340
}
```
Do not publish port 3340 on a public address: the token would travel in the clear.

## Troubleshooting
- `curl https://relay.example.org/healthz` must answer `{"status":"ok",...}` (in proxy mode the same URL, through the proxy).
- The container restarts over and over: `docker compose logs` names the missing or wrong variable.
- No certificate (TLS errors): check that the DNS name points here, that 443 reaches the container directly, and
  the `acme` errors in the logs. `RUST_LOG=info` shows more. Let's Encrypt limits repeated failed attempts, so fix
  the cause before restarting many times. Keep the volume, so the certificate is not asked for again.
- Flowcode says the token is refused: the link is older than the relay's token; paste the one in the logs.
- Flowcode says the relay is unreachable: port 443 closed, or wrong DNS record (also an `AAAA` one).
- UDP not answering: open `7842/udp` in the firewall and at the provider, then paste the link again.
- `healthy` only says the process listens; it does not check the certificate.
