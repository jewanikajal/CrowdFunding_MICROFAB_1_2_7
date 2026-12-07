#!/usr/bin/env bash
# Seven-channel security/privacy suite: v2 (as published) vs v3 (hardened), each on a fresh network.
#   results/seven/{v2,v3}.json + results/seven/{v2,v3}.log
set -euo pipefail
cd "$(dirname "$0")"
OUT=results/seven; mkdir -p "$OUT"
run() { docker run --rm --network cfnet -v "$PWD":/b -v "$PWD/work/net/crypto":/crypto:ro -e NODE_PATH=/b/loadgen/node_modules \
          node:22-slim node /b/attacks/seven.js "$1" "/b/$OUT/$1.json" 2>&1 | tee "$OUT/$1.log"; }
for v in ${VERSIONS:-v2 v3}; do
  if [ "$v" = v3 ]; then SEVEN_V3=1 ./network.sh up 1 1 seven; else ./network.sh up 1 1 seven; fi
  sleep "${GOSSIP_WAIT_S:-45}"   # let gossip membership settle before private data is disseminated
  run "$v"
done
./network.sh down
