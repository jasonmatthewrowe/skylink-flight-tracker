#!/bin/sh
# SkyLink container entrypoint.
#
#   1. Seed /data on first run from the artifacts baked into the image, so a
#      fresh container serves a working map before it has collected anything.
#   2. Fix ownership and drop to PUID/PGID (Unraid passes 99:100 by default),
#      so files on the array are not owned by root.
#   3. exec the server, making it PID 1 so it receives SIGTERM from
#      `docker stop` and can shut down cleanly.
set -e

DATA_DIR="${SKYLINK_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR"

# Seed any artifact missing from the volume. Never overwrite: the volume's copy
# is the live one, kept current by the scheduled rebuild.
if [ -d /seed ]; then
    for f in /seed/*; do
        [ -e "$f" ] || continue
        name=$(basename "$f")
        if [ ! -e "$DATA_DIR/$name" ]; then
            echo "[entrypoint] seeding $name"
            cp -a "$f" "$DATA_DIR/$name"
        fi
    done
fi

if [ -z "$SWIM_CLIENT_URL" ] || [ -z "$SWIM_QUEUE_NAME" ]; then
    echo "[entrypoint] WARNING: SWIM_CLIENT_URL / SWIM_QUEUE_NAME not set."
    echo "[entrypoint] The API and map will serve, but no live data will be collected."
fi

# Run as the requested uid/gid when started as root.
if [ "$(id -u)" = "0" ]; then
    PUID="${PUID:-99}"
    PGID="${PGID:-100}"

    if ! getent group skylink >/dev/null 2>&1; then
        groupadd -o -g "$PGID" skylink 2>/dev/null || true
    fi
    if ! getent passwd skylink >/dev/null 2>&1; then
        useradd -o -u "$PUID" -g "$PGID" -d /app -s /sbin/nologin skylink 2>/dev/null || true
    fi

    chown -R "$PUID:$PGID" "$DATA_DIR" 2>/dev/null || true
    echo "[entrypoint] starting as ${PUID}:${PGID}, data in ${DATA_DIR}"
    exec gosu "$PUID:$PGID" "$@"
fi

echo "[entrypoint] starting as $(id -u):$(id -g), data in ${DATA_DIR}"
exec "$@"
