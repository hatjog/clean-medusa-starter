#!/usr/bin/env python3
"""Run reversible source mutants against unit contracts, never shared node_modules.

Load gp-test env before running; --output-dir is a tracked story evidence folder.
This is NOT evidence of the full PG saga (run its separate integration profile).
Run sequentially, without another test process reading these source files.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--output-dir", type=Path, required=True)
args = parser.parse_args()
out = args.output_dir.resolve()
out.mkdir(parents=True, exist_ok=True)
hook = root / "packages/api/src/workflows/hooks/complete-cart-split-orders-captured-payment-reversal.ts"
probe = root / "packages/api/src/lib/payment/cart-completion-authorization-guard.ts"
config = root / "medusa-config.ts"
mutants = [
    ("M1", hook, "if (!input) return", "return", "complete-cart-split-orders-captured-payment-reversal"),
    ("M2", hook, "    throw error", "    return", "complete-cart-split-orders-captured-payment-reversal"),
    ("M3", hook, "if (!payment?.captured_at || payment.canceled_at) return", "if (payment?.canceled_at) return", "complete-cart-split-orders-captured-payment-reversal"),
    ("M4", hook, "    await paymentModule.deletePaymentSession(session.id)", "    return\n    await paymentModule.deletePaymentSession(session.id)", "complete-cart-split-orders-captured-payment-reversal"),
    ("M8", probe, "     AND p.canceled_at IS NULL", "", "cart-completion-reversal-probe-contract"),
    ("capture-manual", config, "capture: true", "capture: false", "captured-payment-capture-config"),
]
results = []
for name, source, old, new, pattern in mutants:
    original = source.read_bytes()
    text = original.decode().replace("\r\n", "\n")
    if text.count(old) != 1:
        raise RuntimeError(f"{name}: mutation anchor missing or ambiguous")
    mutated = text.replace(old, new)
    if b"\r\n" in original:
        mutated = mutated.replace("\n", "\r\n")
    try:
        source.write_bytes(mutated.encode())
        with (out / f"{name}.log").open("w") as log:
            run = subprocess.run(["pnpm", "run", "test:unit", pattern, "--json", f"--outputFile={out / (name + '.json')}"], cwd=root, stdout=log, stderr=subprocess.STDOUT, env=os.environ)
        report = json.loads((out / f"{name}.json").read_text())
        red = sorted(t["fullName"] for s in report["testResults"] for t in s.get("assertionResults", []) if t["status"] == "failed")
        results.append({"mutant": name, "rc": run.returncode, "red_names": red, "proof_scope": "unit handler / SQL or configuration contract; PG saga NEEDS-LIVE-RUN"})
        if run.returncode == 0 or not red:
            raise RuntimeError(f"{name}: mutant did not produce named red tests")
    finally:
        source.write_bytes(original)
(out / "reversal-mutants-red-runs.txt").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n")
print(json.dumps(results, ensure_ascii=False, indent=2))
