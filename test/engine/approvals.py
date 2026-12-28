"""Runs each staged flow of approvals.test.ts twice: in one playbook, and segment by segment."""
import glob
import json
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor


def play(folder, file, variables, tag):
    with open(f"{folder}/vars-{tag}.json", "w") as out:
        json.dump(variables, out)
    with open(f"{folder}/out-{tag}.txt", "w") as out:
        return subprocess.run(
            ["ansible-playbook", "-i", "inventory.ini", "-e", f"@vars-{tag}.json", file],
            cwd=folder,
            env={**os.environ, "AFD_EVENTS": f"{folder}/ev-{tag}.jsonl"},
            stdout=out,
            stderr=subprocess.STDOUT,
        ).returncode


def carried(folder, tag):
    found = {}
    with open(f"{folder}/ev-{tag}.jsonl") as events:
        for line in events:
            event = json.loads(line)
            if event.get("event") == "stats":
                found = event.get("custom") or found
    return found


def one(folder):
    with open(f"{folder}/meta.json") as file:
        meta = json.load(file)
    whole = play(folder, meta["root"], {**meta["vars"], "afd_approvals": meta["approvals"]}, "whole")
    chain, variables = [], meta["vars"]
    at = next(s for s in meta["segments"] if s["name"] == "start")
    while at:
        tag = f"s{len(chain)}"
        chain.append([at["name"], play(folder, at["file"], variables, tag)])
        if not at.get("gate"):
            break
        state = carried(folder, tag)
        variables = {**meta["vars"], **state}
        if any(str(state.get(k)).lower() == "true" for k in ("afd_gate_empty", "afd_stopped_all")):
            at = next(s for s in meta["segments"] if s.get("finish"))
            continue
        said = meta["approvals"][at["gateKey"]]
        variables["afd_gate_outcome"] = said
        port = "approved" if said == "approved" else "rejected"
        at = next(
            s
            for s in meta["segments"]
            if s.get("parent") == at["name"] and s["entry"]["outcome"] == port
        )
    with open(f"{folder}/result.json", "w") as out:
        json.dump({"whole": whole, "chain": chain}, out)


with ThreadPoolExecutor(3) as pool:
    list(pool.map(one, sorted(glob.glob("/work/c*"))))
