# syntax=docker/dockerfile:1.7
# Flowcode headless host. Build from the repo root:
#   docker build -f docker/Dockerfile -t flowcode-host .

# ---- build ---------------------------------------------------------------
FROM node:20-bookworm AS build
ENV DEBIAN_FRONTEND=noninteractive CARGO_HOME=/cargo RUSTUP_HOME=/rustup \
    PATH=/cargo/bin:$PATH GGML_NATIVE=OFF
RUN apt-get update && apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev \
      libsoup-3.0-dev build-essential pkg-config libasound2-dev libclang-dev clang cmake \
      libssl-dev curl ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
WORKDIR /src
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
RUN npm run build && npm run build:web
RUN --mount=type=cache,target=/cargo/registry \
    --mount=type=cache,target=/cargo/git \
    --mount=type=cache,target=/src/src-tauri/target \
    cargo build --release --manifest-path src-tauri/Cargo.toml -p flowcode \
 && cp src-tauri/target/release/flowcode /flowcode

# ---- chat adapters -------------------------------------------------------
# What chats talk to the agents through, at the versions this release pins in acp_adapters.rs. In the image, so the
# first chat of a new host starts at once instead of downloading hundreds of MB.
FROM node:22-bookworm-slim AS node
FROM node AS adapters
COPY src-tauri/src/acp_adapters.rs /tmp/pins.rs
RUN set -e; for agent in claude codex; do \
      spec="$(sed -n "s/^ *\"$agent\" => Some(\"\(@[^\"]*@[0-9][^\"]*\)\").*/\1/p" /tmp/pins.rs | head -n1)"; \
      [ -n "$spec" ] || { echo "no pinned adapter for $agent" >&2; exit 1; }; \
      npm install --prefix "/adapters/$agent" "$spec" --ignore-scripts --no-audit --no-fund --omit=dev --loglevel=error; \
    done; chmod -R a+rX /adapters

# ---- runtime -------------------------------------------------------------
FROM debian:bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/MaxMoffa/flowcode" \
      org.opencontainers.image.description="Flowcode headless host: agents in sandboxes, reachable as a remote PC and over MCP"
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-2 libasound2 \
      xvfb xauth dbus-x11 git ca-certificates curl bash procps tini openssh-client passwd util-linux \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

COPY --from=adapters /adapters /usr/local/lib/flowcode-acp

# Agent CLIs (space separated names: claude codex).
ARG AGENTS="claude codex"
RUN set -e; pk=""; for a in $AGENTS; do case "$a" in \
      claude) pk="$pk @anthropic-ai/claude-code" ;; \
      codex) pk="$pk @openai/codex" ;; \
      *) echo "unknown agent $a" >&2; exit 1 ;; esac; done; \
    [ -z "$pk" ] || npm install -g --no-audit --no-fund $pk

# uid 568 is the one Flow OS spaces run as (space contract, section 4). The entrypoint hands volumes made for
# the old uid (1000) over to it at start, or keeps 1000 when the container is run with PUID=1000.
# The shared agent install (made by the entrypoint, filled by the admin from Settings › Agenti) comes first on
# every login shell's PATH too: Debian's /etc/profile resets PATH, then sources /etc/profile.d.
RUN printf '%s\n' 'd="${FLOWCODE_AGENTS_DIR:-/home/.flowcode-agents}/bin"' \
      'case ":$PATH:" in *":$d:"*) ;; *) PATH="$d:$PATH" ;; esac' 'export PATH DISABLE_AUTOUPDATER=1' \
      > /etc/profile.d/flowcode-agents.sh
RUN useradd -m -u 568 -s /bin/bash flowcode && mkdir /work /data /config && chown flowcode /work /data /config && chmod 0711 /home/flowcode
COPY --from=build /flowcode /usr/local/bin/flowcode
# The desktop UI for a plain browser, served on :7777 (see README, "Web UI").
COPY --from=build /src/dist-web /usr/share/flowcode/web
COPY docker/entrypoint.sh docker/healthcheck.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/healthcheck.sh
# No `USER` here: the entrypoint starts as root only to fix the ownership of volumes, then runs the app as
# `flowcode` (uid 568, or PUID). A container started with `--user 568` skips that and runs as it is.
# FLOW_VERSION is what the space manifest reports; the workflow passes the crate's version.
ARG FLOW_VERSION=""
ENV HOME=/home/flowcode FLOWCODE_HEADLESS=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
    LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1 FLOW_VERSION=$FLOW_VERSION FLOW_DATA=/data FLOW_CONFIG=/config
WORKDIR /work
# 7777 standalone; 3070 once FLOW_SPACE_KEY or FLOW_PORT makes it a Flow OS space.
EXPOSE 7777 3070
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["/usr/local/bin/healthcheck.sh"]
# /home holds the app's own state (/home/flowcode: ~/.config/com.maxmoffa.flowcode with the accounts, the
# adapters in ~/.local/share/...) and one private home per Flowcode user (/home/<name>, with their projects in
# ~/progetti and their agent sign-ins in ~/.claude, ~/.codex...). /work is only an older host's folder.
VOLUME ["/home"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
