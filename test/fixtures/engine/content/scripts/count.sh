#!/bin/sh
# Engine test script (AFD-275): counts its arguments, compares stdin with AFD_INPUT, and says
# whether the run is in check mode, as one JSON object.
same=no
if [ "$1" = "--stdin" ]; then
  shift
  IFS= read -r line || true
  [ "$line" = "$AFD_INPUT" ] && same=yes
fi
printf '{"words": %d, "same": "%s", "mode": "%s"}\n' "$#" "$same" "$AFD_CHECK_MODE"
