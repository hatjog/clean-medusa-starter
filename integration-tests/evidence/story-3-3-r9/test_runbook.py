"""Sprawdzenie poleceń R-4 bez uruchamiania backendu ani odczytu sekretów."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[5]
STORY = ROOT / "_bmad-output/releases/v1.17.0/implementation-artifacts/3-3-powierzchnie-rdzenia-bez-zrodla-rynku.md"


def runbook():
    return STORY.read_text().split("### Completion Notes — runda 9: po integracji", 1)[1].split("### File List", 1)[0]


def test_bash_syntax_entrypoints_and_phase_order():
    text = runbook()
    blocks = re.findall(r"```bash\n(.*?)```", text, re.S)
    assert blocks
    for block in blocks:
        result = subprocess.run(["bash", "-n"], input=block, text=True, capture_output=True)
        assert result.returncode == 0, result.stderr
    for file in set(re.findall(r"(?:integration-tests|scripts)/[\w/.-]+\.(?:ts|cjs)", text)):
        assert (ROOT / "GP/backend" / file).is_file(), file
    positions = [text.index(command) for command in ["pnpm install", "pnpm run build", "pnpm exec medusa db:migrate",
        "story-3-3-r7-provision-secrets.cjs", "--mode start", "--runtime-registry-json"]]
    assert positions == sorted(positions)
    assert "GP_CONFIG_ROOT=/home/robsz/prj/GP/GP/config" in text
    assert "GP_WORKFLOW_ENGINE_DATABASE_PASSWORD" in text and "GP_AUTH_IDENTITY_DATABASE_PASSWORD" in text


def test_f5_wait_rejects_old_capture_and_only_exports_current_process(tmp_path):
    code = runbook().split("<<'WAIT_F5' || exit $?\n", 1)[1].split("\nWAIT_F5", 1)[0]
    code = code.replace("time.monotonic()+120", "time.monotonic()+0.05").replace("time.sleep(1)", "time.sleep(0.01)")
    env = {**os.environ, "GP_R9_SESSION": str(tmp_path), "GP_R9_EVIDENCE": str(tmp_path),
           "GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID": "fresh-run"}
    capture = tmp_path / "start-server.123.json"
    doc = {"capture_run_id": "old-run", "pid": 123, "armed": True,
           "phases": [{"phase": "f5", "result": "complete"}], "runtime_registry_path": "/tmp/current-runtime.json"}
    capture.write_text(json.dumps(doc))
    assert subprocess.run([sys.executable, "-c", code], env=env, capture_output=True).returncode != 0
    assert not (tmp_path / "pid").exists() and not (tmp_path / "runtime-path").exists()
    doc["capture_run_id"] = "fresh-run"
    capture.write_text(json.dumps(doc))
    assert subprocess.run([sys.executable, "-c", code], env=env, capture_output=True).returncode == 0
    assert (tmp_path / "pid").read_text() == "123"
    assert (tmp_path / "runtime-path").read_text() == "/tmp/current-runtime.json"
