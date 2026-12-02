#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version="${USCRIPT_VERSION:-0.1.0-dev.$(date +%s)}"
export TOKENNE_ORIGIN="${TOKENNE_ORIGIN:-http://127.0.0.1:8080}"
export USCRIPT_VERSION="$version"
export USCRIPT_UPDATE_URL="${USCRIPT_UPDATE_URL:-http://127.0.0.1:8090/hub-companion.user.js}"
export USCRIPT_DOWNLOAD_URL="${USCRIPT_DOWNLOAD_URL:-$USCRIPT_UPDATE_URL}"
bun run build
printf 'dev build %s\ninstall/update URL: %s\n' "$version" "$USCRIPT_UPDATE_URL"
