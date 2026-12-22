#!/usr/bin/env bash
# Runs one saved test N times in each mode and prints pass rate, median time, steps and cost per mode.
# Usage: scripts/compare-modes.sh <test-file> <runs-per-mode> [extra cli args...]
# Example: scripts/compare-modes.sh tests/android/byot-save-route-and-validate.txt 3 --platform android --provider claude
set -euo pipefail
TEST="$1"; N="$2"; shift 2
OUT="runs/compare-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
for MODE in default full-vision; do
  for i in $(seq 1 "$N"); do
    FLAGS=""
    if [ "$MODE" = "full-vision" ]; then FLAGS="--full-vision"; fi
    echo "== $MODE run $i"
    node src/cli.ts --test "$TEST" --out "$OUT/$MODE" $FLAGS "$@" || true
  done
done
node scripts/summarize-compare.mjs "$OUT"
