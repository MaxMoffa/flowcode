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

# ---- runtime -------------------------------------------------------------
FROM node:22-bookworm-slim AS node
FROM debian:bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/MaxMoffa/flowcode" \
      org.opencontainers.image.description="Flowcode headless host: agents in sandboxes, reachable as a remote PC and over MCP"
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-2 libasound2 \
      xvfb xauth dbus-x11 git ca-certificates curl bash procps tini openssh-client \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Agent CLIs (space separated names: claude codex). Chat ACP adapters are
# downloaded by Flowcode itself on first use into the home volume.
ARG AGENTS="claude codex"
RUN set -e; pk=""; for a in $AGENTS; do case "$a" in \
      claude) pk="$pk @anthropic-ai/claude-code" ;; \
      codex) pk="$pk @openai/codex" ;; \
      *) echo "unknown agent $a" >&2; exit 1 ;; esac; done; \
    [ -z "$pk" ] || npm install -g --no-audit --no-fund $pk

RUN useradd -m -u 1000 -s /bin/bash flowcode && mkdir /work && chown flowcode /work
COPY --from=build /flowcode /usr/local/bin/flowcode
# The desktop UI for a plain browser, served on :7777 (see README, "Web UI").
COPY --from=build /src/dist-web /usr/share/flowcode/web
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
USER flowcode
ENV HOME=/home/flowcode FLOWCODE_HEADLESS=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
    LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1
WORKDIR /work
EXPOSE 7777
# /home/flowcode holds the app config (~/.config/com.maxmoffa.flowcode), the
# adapters (~/.local/share/...) and agent credentials (~/.claude, ~/.codex).
VOLUME ["/home/flowcode", "/work"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
