#!/usr/bin/env python3
"""Ask the change calendar for the site's next maintenance window (Device report sample).

It runs once on the controller for all the devices of the run: one question for the site, not
one per device. It reads the step's inputs as JSON from AFD_INPUT, so the designer offers
"site" and "run_hosts" as inputs. The calendar is a table here, so the sample runs anywhere.
"""

import json
import os
import sys

# Fictional calendar. A real script would ask the change management system.
WINDOWS = {
    "lab": "Saturday 22:00-02:00 UTC",
    "hq": "Sunday 01:00-05:00 UTC",
}


def main() -> int:
    data = json.loads(os.environ["AFD_INPUT"])
    site = data["site"]
    hosts = data.get("run_hosts") or []
    window = WINDOWS.get(site)
    if window is None:
        print(f"no maintenance window is booked for site {site}", file=sys.stderr)
        return 2  # every device of the run takes failed_hosts
    print(json.dumps({"window": window, "devices_in_window": len(hosts)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
