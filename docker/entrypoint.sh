#!/bin/sh
# SkyLink container entrypoint.
#
#   1. Seed /data on first run from the artifacts baked into the image, so a
#      fresh container serves a working map and real frequencies before it has
#      collected or downloaded anything.
#   2. Fix ownership and drop to PUID/PGID (Unraid passes 99:100 by default),
#      so files on the array are not owned by root.
#   3. exec the server, making it PID 1 so it receives SIGTERM from
#      `docker stop` and can flush its buffers before dying.
set -e

DATA_DIR="${SKYLINK_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR"

# Seed any artifact missing from the volume. Never overwrite: the volume's copy
# is the live one, kept current by the scheduled rebuild (sectors.geojson,
# handoffs.json) and the 28-day NASR refresh (artccFrequencies.json,
# terminalFrequencies.json). Both write here rather than to /app/data, which is
# root-owned while the server runs as PUID/PGID.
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

if [ -z "$SWIM_CLIENT_URL" ] || [ -z "$SWIM_QUEUE_NAME" ] || \
   [ -z "$SWIM_USERNAME" ] || [ -z "$SWIM_PASSWORD" ]; then
    echo "[entrypoint] WARNING: SWIM credentials are incomplete."
    echo "[entrypoint] The API and map will serve from whatever is already in"
    echo "[entrypoint] $DATA_DIR, but nothing new will be collected. Set"
    echo "[entrypoint] SWIM_CLIENT_URL, SWIM_QUEUE_NAME, SWIM_USERNAME and"
    echo "[entrypoint] SWIM_PASSWORD from your SCDS subscription at scds.aero."
fi

# Run as the requested uid/gid when started as root. setpriv comes from
# util-linux in the Debian base, so there is no gosu to install. --clear-groups
# drops root's supplementary groups, which a bare `su` would leave behind.
if [ "$(id -u)" = "0" ]; then
    PUID="${PUID:-99}"
    PGID="${PGID:-100}"

    chown -R "$PUID:$PGID" "$DATA_DIR" 2>/dev/null || \
        echo "[entrypoint] WARNING: could not chown $DATA_DIR to ${PUID}:${PGID}"

    echo "[entrypoint] starting as ${PUID}:${PGID}, data in ${DATA_DIR}"
    exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups "$@"
fi

echo "[entrypoint] starting as $(id -u):$(id -g), data in ${DATA_DIR}"
exec "$@"
