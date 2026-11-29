#!/bin/sh
# Test harness for trace-sample: runs one test and writes it to a capture store as
# <store>/runs/<run-id>/{run.json,capture.fbt}, with the ELF in <store>/elf/<build id>.elf.
# Prints the run directory. The worked example of a harness writing runs for
# `flowbook trace import` (see clib/fbtrace/README.md, "Writing runs for import").
#
#   run-test.sh <store> <test>     test: requests-<n>, n >= 1
#
# Builds into ${BUILD:-<this dir>/build} first when the binary is missing or older than its
# inputs. Relative store and BUILD paths are relative to the caller's directory. Exits 1 when
# the test fails (the run is still written, with verdict "fail").
#
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Ramees Puzakkal
set -eu

usage() {
  echo "usage: run-test.sh <store> requests-<n>   (n >= 1)" >&2
  exit 2
}
[ $# -eq 2 ] || usage
test_name=$2
case $test_name in
  requests-*) n=${test_name#requests-} ;;
  *) usage ;;
esac
case $n in
  '' | *[!0-9]*) usage ;;
esac
[ "$n" -ge 1 ] || usage

here=$(cd "$(dirname "$0")" && pwd)
# Resolved before the cd below, like the store: a relative BUILD is relative to the caller.
build=${BUILD:-$here/build}
case $build in
  /*) ;;
  *) build=$(pwd)/$build ;;
esac
bin=$build/trace-sample

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
else
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
fi

# The store path is resolved before the cd below, so a relative one means relative to the caller.
mkdir -p "$1/runs" "$1/elf"
store=$(cd "$1" && pwd)

# Build inputs: what build.sh hashes into the build id, plus build.sh itself.
inputs="src build.sh ../../clib/fbtrace"
cd "$here"
# shellcheck disable=SC2086
if [ ! -x "$bin" ] || [ -n "$(find $inputs -newer "$bin" 2>/dev/null)" ]; then
  sh "$here/build.sh" "$build" >&2
fi
build_id=$(sed -n 's/.*"\(.*\)".*/\1/p' "$build/build_id.c")

stamp=$(date -u +%Y%m%dT%H%M%SZ)
started=$(echo "$stamp" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3T\4:\5:\6Z/')
run=$stamp-$test_name
k=2
while [ -e "$store/runs/$run" ]; do
  run=$stamp-$test_name-$k
  k=$((k + 1))
done
dir=$store/runs/$run
mkdir "$dir"

# Ring: at least 1 MiB and 1024 bytes per request (holds the whole run), rounded up to a power of two.
ring=1048576
while [ "$ring" -lt $((n * 1024)) ]; do ring=$((ring * 2)); done

if "$bin" "$dir/capture.fbt" "$ring" 0 "$n" >&2; then verdict=pass; else verdict=fail; fi

elf=../../elf/$build_id.elf
cp "$bin" "$store/elf/$build_id.elf"
commit=$(git rev-parse HEAD)
# shellcheck disable=SC2086
if [ -n "$(git status --porcelain -- $inputs)" ]; then dirty=true; else dirty=false; fi

cat >"$dir/run.json" <<EOF
{
  "format": 1,
  "run": "$run",
  "test": "$test_name",
  "verdict": "$verdict",
  "started": "$started",
  "commits": { ".": "$commit" },
  "dirty": $dirty,
  "capture": "capture.fbt",
  "elf": "$elf",
  "files": {
    "capture.fbt": "sha256:$(sha256 "$dir/capture.fbt")",
    "$elf": "sha256:$(sha256 "$store/elf/$build_id.elf")"
  }
}
EOF

echo "$dir"
[ "$verdict" = pass ] || exit 1
