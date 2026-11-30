"""Project full Jest JSON into counts and failed-name sets; no stack/env output."""
import hashlib
import json
import re
import sys
from pathlib import Path


def summarize(file):
    raw = Path(file).read_bytes()
    doc = json.loads(raw)
    failed = set()
    suites = []
    for suite in doc["testResults"]:
        name = suite["name"].replace("\\", "/").split("/packages/", 1)[-1]
        if "/packages/" in suite["name"].replace("\\", "/"):
            name = "packages/" + name
        failures = [test["fullName"] for test in suite["assertionResults"] if test["status"] == "failed"]
        failed.update(failures)
        if suite["status"] == "failed" and not failures:
            failed.add("SUITE::" + name)
        suites.append({"name": name, "status": suite["status"], "failed_names": failures})
    result = {"schema": "gp.unit-name-set/1", "measurement": "full pnpm run test:unit, no pattern",
              "raw_sha256": hashlib.sha256(raw).hexdigest(), "failed_names": sorted(failed),
              "counts": {key: value for key, value in doc.items() if key.startswith("num")}, "suites": suites}
    # Evidence never contains a password segment, even a fixture placeholder.
    text = json.dumps(result, ensure_ascii=False, indent=2)
    text = re.sub(r"([a-z][a-z0-9+.-]*://[^/:\s\"'<>@]+):[^@/\s\"'<>]*@", r"\1@", text)
    return json.loads(text)


if __name__ == "__main__":
    before, after = map(summarize, sys.argv[1:3])
    out = Path(__file__).parent
    for label, doc in (("before", before), ("after", after)):
        (out / f"unit-{label}.json").write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    report = {"schema": "gp.unit-name-set-regression/1", "baseline_sha": "bc8ead6daa7cf80250ed9c893aafb3424d00cca8",
              "before": before["failed_names"], "after": after["failed_names"],
              "new_red": sorted(set(after["failed_names"]) - set(before["failed_names"])),
              "resolved": sorted(set(before["failed_names"]) - set(after["failed_names"]))}
    (out / "unit-regression.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False))
