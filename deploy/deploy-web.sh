#!/usr/bin/env bash
# Build web/ and publish it to the web root on the VPS.
# Usage: deploy/deploy-web.sh <ssh-host> [remote-dir]
set -euo pipefail
HOST="${1:?usage: deploy-web.sh <ssh-host> [remote-dir]}"
DEST="${2:-/var/www/jovial-web}"
cd "$(dirname "$0")/../web"
npm ci
npm run build
TMP="/tmp/jovial-web-$$"
tar -C dist -czf - . | ssh "$HOST" "mkdir -p $TMP && tar -C $TMP -xzf - && sudo mkdir -p $DEST && sudo rsync -a --delete $TMP/ $DEST/ && sudo chown -R www-data:www-data $DEST && rm -rf $TMP"
echo "Deployed to $HOST:$DEST"
