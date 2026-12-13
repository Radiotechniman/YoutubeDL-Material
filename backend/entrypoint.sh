#!/bin/bash
set -eu

# Ensure cache dir exists for Deno / yt-dlp
mkdir -p "${XDG_CACHE_HOME:-/app/appdata/.cache}" || true

# chown current working directory (and venv if present) to current user
echo "[entrypoint] setup permission, this may take a while"
find . \! -user "$UID" -exec chown "$UID:$GID" '{}' + || echo "WARNING! Could not change directory ownership. If you manage permissions externally this is fine, otherwise you may experience issues when downloading or deleting videos."
if [ -n "${YTDL_VENV_PATH:-}" ] && [ -d "$YTDL_VENV_PATH" ]; then
    chown -R "$UID:$GID" "$YTDL_VENV_PATH" 2>/dev/null || true
fi
exec gosu "$UID:$GID" "$@"
