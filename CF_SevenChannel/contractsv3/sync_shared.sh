#!/usr/bin/env bash
# Copy the shared hardening layer into the four chaincode modules (each must be self-contained for packaging).
set -euo pipefail
cd "$(dirname "$0")"
for o in startuporg validatororg investororg platformorg; do
  cp shared/cross_channel.go shared/security.go shared/bridge.go "$o/"
done
cp shared/token_operations.platform.go platformorg/token_operations.go
