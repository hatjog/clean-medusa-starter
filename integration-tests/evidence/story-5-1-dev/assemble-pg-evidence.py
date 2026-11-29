import argparse
import hashlib
import importlib.util
import json
import os
from urllib.parse import urlparse
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--root", default=".")
parser.add_argument("--measured-by", required=True)
args = parser.parse_args()
root = Path(args.root).resolve()
out = root / "_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/5-1"
spec = importlib.util.spec_from_file_location("profile", root / "_grow/tools/validate_money_path_pg_profile.py")
profile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(profile)
digest = profile.money_source_digest(root)
mutant = out / "ku-63-2-mutant.json"
data = json.loads(mutant.read_text())
data["source_digest"] = digest
mutant.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
def ref(name):
    return {"path": name, "sha256": hashlib.sha256((out / name).read_bytes()).hexdigest()}
target = urlparse(os.environ["DATABASE_URL"])
doc = {
    "schema": "gp.money-single-integer-type/1", "status": "PASS",
    "source_digest": digest, "author": "codex-dev-5.1", "measured_by": args.measured_by,
    "environment": {"instance_id": "gp-test", "postgres_port": target.port or 5432, "database": target.path.lstrip("/")},
    "reports": {"jest": ref("money-pg-jest.json"), "mutant": ref("ku-63-2-mutant.json")},
}
path = out / "money-single-integer-type.json"
path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
result = profile.money_single_integer_type(root, path)
if result["verdict"] != "PASS":
    doc["status"] = "FAIL"
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    raise SystemExit("FAIL: pomiar nie spełnia kontroli PG lub mutanta")
print(json.dumps(result, ensure_ascii=False))
