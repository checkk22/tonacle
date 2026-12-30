#!/bin/sh
# Runs as UID 10001 (Dockerfile USER). Checks /data and the compose secret, then exec.
set -eu

TONACLE_UID="${TONACLE_UID:-10001}"
TONACLE_GID="${TONACLE_GID:-10001}"
DATA_DIR="${TONACLE_DATA_DIR:-/data}"
KEY_SRC="${TONACLE_MASTER_KEY_FILE:-/run/secrets/master_key}"

if [ "$(id -u)" != "$TONACLE_UID" ]; then
  echo "container must run as uid $TONACLE_UID (got $(id -u))" >&2
  exit 1
fi

if [ ! -d "$DATA_DIR" ]; then
  echo "data dir missing: $DATA_DIR" >&2
  exit 1
fi

mode=$(stat -c '%a' "$DATA_DIR")
owner=$(stat -c '%u:%g' "$DATA_DIR")
if [ "$mode" != "700" ] || [ "$owner" != "${TONACLE_UID}:${TONACLE_GID}" ]; then
  echo "data dir must be mode 0700 and owned by ${TONACLE_UID}:${TONACLE_GID} (got mode=$mode owner=$owner)" >&2
  exit 1
fi

if [ ! -f "$KEY_SRC" ]; then
  echo "master key secret missing at $KEY_SRC" >&2
  exit 1
fi
if [ ! -r "$KEY_SRC" ]; then
  echo "master key at $KEY_SRC is not readable by uid $TONACLE_UID — on the host: sudo chown 10001:10001 <key> && chmod 0400 <key>" >&2
  exit 1
fi

exec "$@"
