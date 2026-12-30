#!/usr/bin/env bash
# Runs several versions of the wallet in turns on one machine, so that a slow machine is slow for all of them.
set -uo pipefail
servers=$1; rounds=$2
old='PRAGMA synchronous = NORMAL;'
make() { rm -rf ".versions/$1"; mkdir -p ".versions/$1"; cp -r src ".versions/$1/src"; sed -i "s/$old/$2/" ".versions/$1/src/wallet.ts"; grep -qF "$2" ".versions/$1/src/wallet.ts" || exit 1; }
make now "$old"
make wal-full 'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;'
make wal-normal 'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;'
for ((round = 1; round <= rounds; round++)); do
  for version in now memory wal-full wal-normal; do
    source=$version; dir=/tmp
    if [ "$version" = memory ]; then source=now; dir=/dev/shm; fi
    DB_DIR=$dir DURATION=15s WALLET_SRC=".versions/$source/src" bash performance/run.sh normal "$servers" > /dev/null 2>&1
    awk -F'|' -v v="$version" -v s="$servers" '/^\| (bet|result|balance)/ {printf "RESULT %s servers=%s %s 95%%=%s 99%%=%s max=%s\n", v, s, $2, $4, $5, $6} /^Visits|^Players/ {print "RESULT", v, $0}' performance-summary.md
  done
done
