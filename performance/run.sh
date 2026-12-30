#!/usr/bin/env bash
# Usage: performance/run.sh normal|spike|limit [number of servers]
# Starts the wallet with an empty database, runs one k6 test, then stops the wallet.
set -euo pipefail
test=${1:-normal}
count=${2:-1}
folder=$(mktemp -d -p "${DB_DIR:-/tmp}")
pids=()
servers=()
trap 'kill "${pids[@]}" 2>/dev/null || true; rm -rf "$folder"' EXIT

for ((i = 0; i < count; i++)); do
  port=$((4100 + i))
  PORT=$port DB_FILE="$folder/wallet.db" node "${WALLET_SRC:-src}/server.ts" &
  pids+=($!)
  servers+=("http://127.0.0.1:$port")
  curl --silent --fail --output /dev/null --retry 20 --retry-delay 1 --retry-connrefused "${servers[$i]}/health"
done

TEST=$test SERVERS=$(IFS=,; echo "${servers[*]}") k6 run --quiet performance/wallet.js
