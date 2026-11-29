#!/usr/bin/env python3
"""Run reversible source mutants against unit contracts or the real PG saga.

Load gp-test env before running; --output-dir is a tracked story evidence folder.
Use --profile saga-pg for M1-M3 through the real workflow orchestrator.
That profile requires isolated *_pg_test URLs and the installed core-flows patch.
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
parser.add_argument("--profile", choices=["unit", "saga-pg"], default="unit")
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
if args.profile == "saga-pg":
    mutants = [m for m in mutants if m[0] in {"M1", "M2", "M3"}]
    command = ["pnpm", "run", "test:integration:story-8-3-split-orders-reversal-pg"]
    proof_scope = "real Mercur split-orders saga, payment module and HTTP /complete, isolated PostgreSQL"
else:
    command = ["pnpm", "run", "test:unit"]
    proof_scope = "unit handler / SQL or configuration contract"
def run_report(name, extra=()):
    report_path = out / f"{name}.json"
    report_path.unlink(missing_ok=True)
    with (out / f"{name}.log").open("w") as log:
        run = subprocess.run(command + list(extra) + ["--json", f"--outputFile={report_path}"], cwd=root, stdout=log, stderr=subprocess.STDOUT, env=os.environ)
    report = json.loads(report_path.read_text())
    red = sorted(t["fullName"] for s in report["testResults"] for t in s.get("assertionResults", []) if t["status"] == "failed")
    return run.returncode, report, red

if args.profile == "saga-pg":
    rc, baseline, red = run_report("control-before")
    if rc or red or baseline["numPassedTests"] != 5:
        raise RuntimeError("Positive saga control failed before mutation")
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
        rc, report, red = run_report(name, [pattern] if args.profile == "unit" else [])
        results.append({"mutant": name, "rc": rc, "red_names": red, "proof_scope": proof_scope})
        if rc == 0 or not red:
            raise RuntimeError(f"{name}: mutant did not produce named red tests")
        if args.profile == "saga-pg":
            expected = {"M1": "S3 HTTP:", "M2": "S4:", "M3": "S1 HTTP:"}[name]
            if not any(n.strip().startswith(expected) for n in red) or not report["numPassedTests"]:
                raise RuntimeError(f"{name}: missing targeted saga failure or passing controls")
    finally:
        source.write_bytes(original)
if args.profile == "saga-pg":
    rc, restored, red = run_report("control-restored")
    if rc or red or restored["numPassedTests"] != 5:
        raise RuntimeError("Positive saga control failed after restoring source")
(out / "reversal-mutants-red-runs.txt").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n")
print(json.dumps(results, ensure_ascii=False, indent=2))
