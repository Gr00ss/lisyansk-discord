#!/usr/bin/env bash
set -euo pipefail

read -r action digest extra <<< "${SSH_ORIGINAL_COMMAND:-}"
if [[ "$action" != deploy || ! "$digest" =~ ^sha256:[0-9a-f]{64}$ || -n "$extra" ]]; then
  exit 2
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
exec 9>.deploy.lock
flock -w 180 9

previous="$(docker compose ps -q bot)"
if [[ -n "$previous" ]]; then
  previous="$(docker inspect --format '{{.Image}}' "$previous")"
fi

export BOT_IMAGE="ghcr.io/gr00ss/lisyansk-discord@$digest"
docker compose pull bot
if docker compose up -d --wait --wait-timeout 120 bot; then
  exit 0
fi
if [[ -n "$previous" ]]; then
  export BOT_IMAGE="$previous"
  docker compose up -d --pull never --wait --wait-timeout 120 bot
fi
exit 1
