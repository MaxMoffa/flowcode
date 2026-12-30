# Self-hosted iroh relay for Flowcode: the official image plus a script that writes its config.
# Build from this folder: docker build -t flowcode-relay .
FROM n0computer/iroh-relay:v1.3.0

COPY --chmod=0755 entrypoint.sh /entrypoint.sh
# A new named volume takes this owner.
RUN mkdir -p /data && chown 10001:10001 /data
VOLUME /data

# The relay only reports errors by default.
ENV RUST_LOG=warn

# Not root. Ports 80 and 443 stay bindable because Docker (20.10 and later) lets any user of a container bind them
# (sysctl net.ipv4.ip_unprivileged_port_start=0, set explicitly in docker-compose.yml). Without that sysctl
# (host networking, some other runtimes) set it, or run with --user 0.
USER 10001:10001

# 80: captive portal check, 443: relay (TLS), 7842/udp: address discovery, 3340: plain HTTP behind a proxy.
EXPOSE 80 443 7842/udp 3340
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/entrypoint.sh", "healthcheck"]
ENTRYPOINT ["/entrypoint.sh"]
