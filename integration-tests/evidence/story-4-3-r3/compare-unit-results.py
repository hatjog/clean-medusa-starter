#!/usr/bin/env python3
"""Porównaj pełne pakiety Jest po uruchomieniu z GP/backend."""
import hashlib
import json
from pathlib import Path

evidence = Path("integration-tests/evidence/story-4-3-r3")


def read(name):
    data = json.loads((evidence / name).read_text())
    assertions = [a for s in data["testResults"] for a in s["assertionResults"]]
    red = sorted({a["fullName"] for a in assertions if a["status"] == "failed"})
    universe = sorted(a["fullName"] for a in assertions)
    unnamed = sorted(s["name"].split("/GP/backend/")[-1] for s in data["testResults"]
                     if s["status"] == "failed" and not s["assertionResults"])
    return {"total": data["numTotalTests"], "passed": data["numPassedTests"],
            "failed": data["numFailedTests"], "skipped": data["numPendingTests"],
            "suites": data["numTotalTestSuites"], "red_names": red,
            "failed_suites_without_assertions": unnamed,
            "all_assertion_names_sha256": hashlib.sha256("\n".join(universe).encode()).hexdigest()}


before = read("unit-before.json")
after = read("unit-after.json")
out = {"profile": "pnpm run test:unit (pełny, bez wzorca)", "before": before, "after": after,
       "new_red_names": sorted(set(after["red_names"]) - set(before["red_names"])),
       "resolved_red_names": sorted(set(before["red_names"]) - set(after["red_names"])),
       "new_failed_suites_without_assertions": sorted(set(after["failed_suites_without_assertions"])
                                                     - set(before["failed_suites_without_assertions"]))}
(evidence / "red-name-sets.json").write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
assert not out["new_red_names"] and not out["new_failed_suites_without_assertions"], out
assert before["total"] == after["total"] and before["all_assertion_names_sha256"] == after["all_assertion_names_sha256"], out
print(json.dumps(out, ensure_ascii=False, indent=2))
