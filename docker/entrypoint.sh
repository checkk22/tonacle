#!/bin/sh
# Drop to the fixed non-root UID after ensuring /data is 0700 and owned by that user.
# Starts as root only to fix the named volume and stage the master-key file; the
# long-running process is never root.
set -eu

TONACLE_UID="${TONACLE_UID:-10001}"
TONACLE_GID="${TONACLE_GID:-10001}"
DATA_DIR="${TONACLE_DATA_DIR:-/data}"
KEY_SRC="${TONACLE_MASTER_KEY_FILE:-/run/secrets/master_key}"
KEY_DST="${TONACLE_MASTER_KEY_STAGED:-/tmp/tonacle-master-key}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown "$TONACLE_UID:$TONACLE_GID" "$DATA_DIR"
  chmod 0700 "$DATA_DIR"

  # Compose `file:` secrets keep host ownership; stage a 0600 copy for UID 10001.
  if [ ! -f "$KEY_SRC" ]; then
    echo "master key secret missing at $KEY_SRC" >&2
    exit 1
  fi
  install -m 0600 -o "$TONACLE_UID" -g "$TONACLE_GID" "$KEY_SRC" "$KEY_DST"

  # Drop privileges and strip capabilities (compose still has cap_drop ALL + no-new-privileges).
  exec setpriv \
    --reuid="$TONACLE_UID" \
    --regid="$TONACLE_GID" \
    --clear-groups \
    --inh-caps=-all \
    --ambient-caps=-all \
    --bounding-set=-all \
    -- "$@"
fi

# Already non-root: refuse a world/group-writable or foreign-owned data dir.
mode=$(stat -c '%a' "$DATA_DIR")
owner=$(stat -c '%u:%g' "$DATA_DIR")
if [ "$mode" != "700" ] || [ "$owner" != "$(id -u):$(id -g)" ]; then
  echo "data dir must be mode 0700 and owned by the container user (got mode=$mode owner=$owner)" >&2
  exit 1
fi

exec "$@"
