#!/usr/bin/env python3
"""Z GP/backend, ze środowiskiem profilu PG: pojedynczy mutant i odtworzenie bajtów."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import urlsplit

root = Path.cwd()
evidence = root / "integration-tests/evidence/story-4-3-r3"
source = root / "packages/api/src/workflows/payment/stripe-payment-audit.ts"
if urlsplit(os.environ.get("DATABASE_URL", "")).path != "/gp_mercur_pg_test":
    raise SystemExit("DATABASE_URL musi wskazywać gp_mercur_pg_test")
if os.environ.get("GP_INSTANCE_ID"):
    raise SystemExit("Przed profilem PG wykonaj unset GP_INSTANCE_ID")
original = source.read_bytes()
old = b"await this.appendContractEvents(client, result, payload, now)"
new = b'if (eventType !== "payment.refunded") await this.appendContractEvents(client, result, payload, now)'
assert original.count(old) == 1
mutant = original.replace(old, new)
cmd = ["pnpm", "run", "test:integration:transactional-outbox-pg", "--testNamePattern=R3/R-2",
       "--json", "--outputFile=integration-tests/evidence/story-4-3-r3/pg-mutant.json"]
try:
    source.write_bytes(mutant)
    with (evidence / "pg-mutant.log").open("w") as log:
        run = subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT, timeout=120)
finally:
    source.write_bytes(original)
assert source.read_bytes() == original
result = json.loads((evidence / "pg-mutant.json").read_text())
red = sorted(a["fullName"] for suite in result["testResults"]
             for a in suite["assertionResults"] if a["status"] == "failed")
measurement = {"command": cmd, "rc": run.returncode, "red_names": red,
               "mutation": {"file": str(source.relative_to(root)),
                            "before": old.decode(), "after": new.decode()},
               "source_sha256": hashlib.sha256(original).hexdigest(),
               "mutant_sha256": hashlib.sha256(mutant).hexdigest(),
               "restored_byte_identical": True}
(evidence / "pg-mutant-measurement.json").write_text(json.dumps(measurement, indent=2, ensure_ascii=False) + "\n")
assert run.returncode != 0 and len(red) == 2, measurement
print("PASS: usunięcie koperty refundu czerwieni oba testy PG; źródło odtworzone bajtowo")
