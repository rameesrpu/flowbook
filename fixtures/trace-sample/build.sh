#!/bin/sh
# Builds trace-sample and fbtrace-drain into <outdir> and writes
# compile_commands.json (instrumented files) next to this script.
#
#   build.sh <outdir>
#
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Ramees Puzakkal
set -eu

if [ $# -ne 1 ]; then
  echo "usage: build.sh <outdir>" >&2
  exit 2
fi

here=$(cd "$(dirname "$0")" && pwd)
clib=$(cd "$here/../../clib/fbtrace" && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
cc=${CC:-gcc}
cflags="-std=c99 -O1 -pthread -fno-pie -Wall -Wextra -Werror -I$clib"
inst="src/main.c src/app/app.c src/disp/disp.c src/stack/mbox.c src/stack/sm.c src/stack/stack.c"

if command -v sha1sum >/dev/null 2>&1; then
  sha1() { sha1sum | cut -c1-12; }
else
  sha1() { shasum -a 1 | cut -c1-12; }
fi

cd "$here"
hash=$(cat src/port.h src/port.c src/main.c src/app/app.h src/app/app.c \
  src/disp/disp.h src/disp/disp.c src/stack/stack.h src/stack/mbox.c src/stack/sm.c src/stack/stack.c \
  "$clib/fbtrace.h" "$clib/fbtrace.c" | sha1)
printf 'const char fbtrace_build_id[] = "trace-sample-%s";\n' "$hash" >"$out/build_id.c"

objs=""
cc_json="["
sep=""
for f in $inst; do
  o="$out/$(echo "$f" | tr / _ | sed 's/\.c$/.o/')"
  # shellcheck disable=SC2086
  $cc $cflags -finstrument-functions -c "$f" -o "$o"
  objs="$objs $o"
  cc_json="$cc_json$sep
  {\"directory\": \"$here\", \"file\": \"$f\",
   \"command\": \"$cc $cflags -finstrument-functions -c $f -o $o\"}"
  sep=","
done
# Written to a temp file and renamed: concurrent builds (the tests) never see it half written.
printf '%s\n]\n' "$cc_json" >"$here/compile_commands.json.$$"
mv "$here/compile_commands.json.$$" "$here/compile_commands.json"

# shellcheck disable=SC2086
$cc $cflags -c src/port.c -o "$out/port.o"
# shellcheck disable=SC2086
$cc $cflags -c "$clib/fbtrace.c" -o "$out/fbtrace.o"
# shellcheck disable=SC2086
$cc $cflags -c "$out/build_id.c" -o "$out/build_id.o"
# shellcheck disable=SC2086
$cc $cflags -no-pie $objs "$out/port.o" "$out/fbtrace.o" "$out/build_id.o" -o "$out/trace-sample"

$cc -std=c99 -O1 -D_POSIX_C_SOURCE=200809L -DFBTRACE_READER_ONLY -I"$clib" \
  "$clib/fbtrace-drain.c" "$clib/fbtrace.c" -o "$out/fbtrace-drain"
