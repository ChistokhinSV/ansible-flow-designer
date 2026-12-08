#!/usr/bin/env python3
"""Engine test script (AFD-275): reads the step's inputs as JSON, prints its outputs as JSON."""

import json
import os
import sys

raw = os.environ["AFD_INPUT"]
# AFD-416: the JSON starts the value, as a script that does not strip it expects.
if not raw.startswith("{"):
    print(f"AFD_INPUT starts with {raw[:1]!r}", file=sys.stderr)
    sys.exit(5)
data = json.loads(raw)
args = sys.argv[1:]
host = args[0] if args else "?"
if data.get("fail_on") == host:
    print(f"refusing {host}", file=sys.stderr)
    sys.exit(3)
# On the controller the inputs come on stdin too; on the targets nothing is piped in.
piped = json.loads(sys.stdin.read()) == data if "--stdin" in args else None
print(json.dumps({"greeting": f"hello {data['site']} from {host}", "piped": piped}))
