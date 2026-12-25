"""Engine test script (AFD-503): ordinary argparse options, and no #! line on purpose. It writes a
message to standard error (AFD-492) and prints what it was given as one JSON object."""

import argparse
import json
import sys

parser = argparse.ArgumentParser()
parser.add_argument("target")
parser.add_argument("files", nargs="*")
parser.add_argument("--text", default="d")
parser.add_argument("--count", type=int, default=3)
parser.add_argument("--note")
parser.add_argument("-t", dest="short")
parser.add_argument("--color", action=argparse.BooleanOptionalAction, default=True)
parser.add_argument("--fast", action=argparse.BooleanOptionalAction)
parser.add_argument("--strict", type=bool, default=True)
parser.add_argument("--tag", action="append")
parser.add_argument("--ports", nargs="+", default=["a", "b"])
parser.add_argument("--dry-run", action="store_true")
args = parser.parse_args()
print("looking at the device {not JSON}", file=sys.stderr)
print(json.dumps({"got": vars(args)}))
