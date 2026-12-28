# SkyLink — single-image flight tracker with the FAA SWIM sector observatory.
#
# One container, one port: Express serves the API and the built client, and
# supervises the Java SWIM consumer as a child process.
#
# Two runtimes are required and neither is optional:
#   * Node >= 22.14 for the built-in `node:sqlite` module (DatabaseSync).
#   * A JRE for lib/jumpstart-jar-with-dependencies.jar, the Solace/JMS client
#     that talks to the FAA broker. The jar's bytecode targets Java 5, so any
#     modern JRE runs it; Debian's headless JDK 17 is the smallest convenient
#     one. The Windows dev tree bundles its own JRE under backend/jre11/, which
#     .dockerignore excludes — the image uses the system java instead.

# ---------------------------------------------------------------- client
FROM node:22-bookworm-slim AS client
WORKDIR /build

COPY client/package*.json ./
# `npm ci` needs a lockfile; fall back for a tree that has none.
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY client/ ./
RUN npm run build


# --------------------------------------------------------------- runtime
FROM node:22-bookworm-slim AS runtime

# default-jre-headless pulls JDK 17 on bookworm. curl is for HEALTHCHECK;
# gosu drops privileges to the PUID/PGID Unraid passes in.
RUN apt-get update && apt-get install -y --no-install-recommends \
        default-jre-headless \
        curl \
        gosu \
    && rm -rf /var/lib/apt/lists/* \
    && java -version

WORKDIR /app

COPY backend/package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi \
    && npm cache clean --force

COPY backend/ ./
COPY --from=client /build/dist ./public

# The baked artifacts are the seed for an empty volume. The entrypoint copies
# them into /data on first run, after which /data is authoritative and the
# scheduled rebuild keeps it current.
RUN mkdir -p /seed /data \
    && cp -a data/. /seed/ 2>/dev/null || true \
    && rm -f /seed/observatory.db /seed/observatory.db-wal /seed/observatory.db-shm

COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    SKYLINK_DATA_DIR=/data \
    PUID=99 \
    PGID=100 \
    TZ=Etc/UTC

VOLUME ["/data"]
EXPOSE 3001

# The feed, not the port, is what "healthy" means: the API answers fine while
# SWIM is dead. /api/health returns 503 once observations go stale.
HEALTHCHECK --interval=60s --timeout=10s --start-period=120s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${PORT}/api/health > /dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server.js"]
