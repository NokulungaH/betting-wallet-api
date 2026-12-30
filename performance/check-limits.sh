#!/usr/bin/env bash
# Do the limits work? Makes each bet 20 ms slower in a copy of the wallet. The test must then miss a limit.
set -uo pipefail
rm -rf .versions/slow; mkdir -p .versions/slow; cp -r src .versions/slow/src
perl -0pi -e 's/const id = randomUUID\(\);\n(\s+this\.#run\(.INSERT INTO bet)/const id = randomUUID();\n      for (const start = performance.now(); performance.now() - start < 20;) { \/* planted delay *\/ }\n$1/' .versions/slow/src/wallet.ts
grep -q 'planted delay' .versions/slow/src/wallet.ts || { echo 'The delay was not planted.'; exit 1; }
WALLET_SRC=.versions/slow/src DURATION=15s bash performance/run.sh normal 1 memory
result=$?
if [ "$result" = 99 ]; then echo 'Good: the slow wallet missed its limits.'; else echo "The slow wallet was not noticed (exit code $result)."; exit 1; fi
