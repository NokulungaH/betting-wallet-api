#!/usr/bin/env bash
# Usage: performance/run.sh normal|spike|limit [number of servers] [memory|disk]
# Starts the wallet with an empty database, runs one k6 test, then stops the wallet.
#
# memory  tests the wallet's own code. Missing a limit fails the run.
# disk    also includes the machine's disk, which differs a lot between machines, so missed limits are only reported.
set -euo pipefail
test=${1:-normal}
count=${2:-1}
storage=${3:-disk}
base=/tmp
if [ "$storage" = memory ]; then base=/dev/shm; fi
folder=$(mktemp -d -p "$base")
pids=()
servers=()
trap 'kill "${pids[@]}" 2>/dev/null || true; rm -rf "$folder"' EXIT

note="Database in memory."
if [ "$storage" = disk ]; then note=$(node performance/disk.js "$folder"); fi

for ((i = 0; i < count; i++)); do
  port=$((4100 + i))
  PORT=$port DB_FILE="$folder/wallet.db" node "${WALLET_SRC:-src}/server.ts" &
  pids+=($!)
  servers+=("http://127.0.0.1:$port")
  curl --silent --fail --output /dev/null --retry 20 --retry-delay 1 --retry-connrefused "${servers[$i]}/health"
done

result=0
TEST=$test NOTE=$note SERVERS=$(IFS=,; echo "${servers[*]}") k6 run --quiet performance/wallet.js || result=$?
if [ "$storage" = disk ] && [ "$result" = 99 ] && grep -q 'were wrong: 0 of .* Double bets: 0\.' performance-summary.md; then
  result=0 # 99 means a limit was missed. Wrong balances or double bets always fail.
fi
exit "$result"
