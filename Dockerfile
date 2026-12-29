# SkyLink — single-image flight tracker with the FAA SWIM sector observatory.
#
# One container, one port: Express serves the API and the built client, and
# supervises the Java SWIM consumer as a child process.
#
# Two runtimes are required and neither is optional:
#   * Node >= 22.14 for the built-in `node:sqlite` module (DatabaseSync).
#   * A JRE for lib/jumpstart-jar-with-dependencies.jar, the Solace/JMS client
#     that talks to the FAA broker. The jar is verified to run on Java 21.
#
# The image installs nothing with apt. The JRE is copied from the official
# Temurin image and the three things apt used to provide are gone:
#   curl   -> the healthcheck is a Node script against the API it guards.
#   gosu   -> setpriv, already in the Debian base, drops to PUID/PGID.
#   JRE    -> COPY --from, so there is no package name to get wrong and no
#             dependence on a Debian mirror being reachable at build time.
# That makes the build reproducible and lets it run on a restricted network.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG JRE_IMAGE=eclipse-temurin:21-jre-jammy

# ------------------------------------------------------------------ jre
# Jammy (glibc 2.35) rather than the noble default: an older glibc build runs
# on bookworm's 2.36, not the other way round. Both were tested; this is the
# one with headroom.
FROM ${JRE_IMAGE} AS jre

# --------------------------------------------------------------- client
FROM ${NODE_IMAGE} AS client
WORKDIR /build

COPY client/package*.json ./
# `--mount=type=secret,id=ca_bundle` is for networks that terminate TLS with
# their own CA (corporate proxies). Pass it with
#   docker build --secret id=ca_bundle,src=/path/to/ca.crt .
# and npm trusts that CA for this layer only — the cert is never written into
# the image. Without the secret the mount is a no-op and this is a plain
# `npm ci`, so ordinary builds need nothing.
RUN --mount=type=secret,id=ca_bundle,target=/tmp/ca_bundle.crt \
    sh -eu -c 'if [ -s /tmp/ca_bundle.crt ]; then export NODE_EXTRA_CA_CERTS=/tmp/ca_bundle.crt; fi; \
               if [ -f package-lock.json ]; then npm ci; else npm install; fi'

COPY client/ ./
RUN npm run build


# --------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime

ENV JAVA_HOME=/opt/java/openjdk
ENV PATH="${JAVA_HOME}/bin:${PATH}"
COPY --from=jre ${JAVA_HOME} ${JAVA_HOME}

WORKDIR /app

COPY backend/package*.json ./
RUN --mount=type=secret,id=ca_bundle,target=/tmp/ca_bundle.crt \
    sh -eu -c 'if [ -s /tmp/ca_bundle.crt ]; then export NODE_EXTRA_CA_CERTS=/tmp/ca_bundle.crt; fi; \
               if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi' \
    && npm cache clean --force

COPY backend/ ./
COPY --from=client /build/dist ./public
COPY docker/healthcheck.js /app/healthcheck.js
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# The baked artifacts are the seed for an empty volume. The entrypoint copies
# them into /data on first run, after which /data is authoritative and the
# scheduled rebuild and NASR refresh keep it current. Only the generated
# artifacts are seeded: the modules that live in backend/data/ are code and stay
# in the image.
#
# The two frequency tables are here for the same reason as the map and graph,
# not because they are collected: they are refreshed on the FAA's 28-day cycle
# by maintenance.js, which cannot write to /app/data (root-owned, while the
# process runs as PUID/PGID). The image copy stays put as the fallback
# sectorFrequency.js reads when the volume has neither.
#
# Each table's `.cycle` sidecar is seeded with it. Without it the refresh would
# have to infer the cycle from the file's mtime, which is when the image was
# built rather than what the table holds - so an image built after a cycle flip,
# from committed tables belonging to the previous cycle, would read as current
# and stay a cycle behind until the 28-day timer came round.
RUN mkdir -p /seed /data \
    && for f in sectors.geojson handoffs.json \
                artccFrequencies.json artccFrequencies.json.cycle \
                terminalFrequencies.json terminalFrequencies.json.cycle; do \
           [ -f "data/$f" ] && cp -a "data/$f" /seed/ || true; \
       done \
    && java -version \
    && node -e "require('node:sqlite')" \
    && setpriv --reuid 99 --regid 100 --clear-groups true

# Links the published package to its repository on GHCR, so the Packages page
# shows the source and the README instead of a bare image.
LABEL org.opencontainers.image.title="SkyLink" \
      org.opencontainers.image.description="Live US flight tracker over the FAA SWIM SFDPS feed, with a self-building ARTCC sector map and handoff predictions." \
      org.opencontainers.image.source="https://github.com/jasonmatthewrowe/skylink-flight-tracker" \
      org.opencontainers.image.licenses="ISC"

ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    SKYLINK_DATA_DIR=/data \
    OBSERVATORY_RAW_RETENTION_HOURS=24 \
    PUID=99 \
    PGID=100 \
    TZ=Etc/UTC

VOLUME ["/data"]
EXPOSE 3001

# The feed, not the port, is what "healthy" means: the API answers fine while
# SWIM is dead. /api/health returns 503 once a configured feed goes stale, and
# 200 when no feed is configured at all — an unconfigured container is idle,
# not broken, and should not sit permanently unhealthy.
HEALTHCHECK --interval=60s --timeout=10s --start-period=180s --retries=3 \
    CMD ["node", "/app/healthcheck.js"]

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server.js"]
