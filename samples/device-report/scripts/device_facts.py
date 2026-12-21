#!/usr/bin/env python3
"""Read one device's model, firmware version and uptime (Device report sample).

A stand-in for a call to the device or its management API: the answers come from the table
below, so the sample runs anywhere. It only reads, so the flow runs it in check runs too.
The designer reads the arguments below and offers them as the step's inputs.
"""

import argparse
import json
import sys

# Fictional devices. A real script would ask the device or its controller.
DEVICES = {
    "fw-01": {"model": "FW-600", "os_version": "7.2.4", "uptime_days": 41},
    "fw-02": {"model": "FW-600", "os_version": "7.0.12", "uptime_days": 203},
    "sw-edge-01": {"model": "SW-48P", "os_version": "7.4.1", "uptime_days": 12},
}


def main() -> int:
    parser = argparse.ArgumentParser(description="Read one device's facts")
    parser.add_argument("--device", required=True, help="The device to read")
    parser.add_argument("--site", default="lab", help="The site the device is at")
    args = parser.parse_args()

    facts = DEVICES.get(args.device)
    if facts is None:
        # Messages go to standard error: standard output is the JSON the flow reads.
        print(f"{args.device} does not answer at site {args.site}", file=sys.stderr)
        return 2  # the device takes failed_hosts
    print(json.dumps(facts))
    return 0


if __name__ == "__main__":
    sys.exit(main())
