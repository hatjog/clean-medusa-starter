"""Mierzy świeże raporty; hash źródeł powstaje przed uruchomieniem testów."""
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import uuid
from urllib.parse import urlsplit

root = Path(__file__).resolve().parents[6]
out = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('profile', root / '_grow/tools/validate_money_path_pg_profile.py')
profile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(profile)
digest = profile.money_source_digest(root)
backend = root / 'GP/backend'
target = urlsplit(os.environ['DATABASE_URL'])
run = {'status': 'RUNNING', 'run_id': str(uuid.uuid4()), 'source_digest': digest,
       'environment': {'instance_id': 'gp-test', 'postgres_port': target.port or 5432,
                       'database': target.path.lstrip('/')}}
marker = out / 'measurement-run.json'


def publish_marker():
    pending = out / ('.measurement-' + run['run_id'] + '.tmp')
    pending.write_text(json.dumps(run, ensure_ascii=False, indent=2) + '\n')
    pending.replace(marker)


# Rozpoczęcie nowego pomiaru unieważnia wcześniejszy komplet także przy tych samych źródłach.
publish_marker()
try:
    with tempfile.TemporaryDirectory(prefix='story-5-1-measure-') as tmp:
        jest_path = Path(tmp) / 'money-pg-jest.json'
        env = {**os.environ, 'GP_RUN_MIGRATION_INTEGRATION': '1'}
        subprocess.run(['pnpm', 'run', 'test:integration:story-5-1-money-single-integer-type-pg',
                        '--json', '--outputFile=' + str(jest_path)], cwd=backend, env=env, check=True)
        mutant_run = subprocess.run(['node', str(out / 'ku-63-2-mutant.cjs')],
                                    cwd=backend, env=env, capture_output=True, text=True, check=True)
        jest = json.loads(jest_path.read_text())
        mutant = json.loads(mutant_run.stdout)
        if profile.money_source_digest(root) != digest:
            raise SystemExit('FAIL: źródła zmieniły się podczas pomiaru; raporty odrzucone')
        reports = {}
        for kind, name, report in [('jest', 'money-pg-jest.json', jest), ('mutant', 'ku-63-2-mutant.json', mutant)]:
            report.update({k: run[k] for k in ('source_digest', 'run_id', 'environment')})
            raw = (json.dumps(report, ensure_ascii=False, indent=2) + '\n').encode()
            (out / name).write_bytes(raw)
            reports[kind] = {'path': name, 'sha256': hashlib.sha256(raw).hexdigest()}
        # Marker jest atomowym zatwierdzeniem pary; ID + hashe wykrywają mieszane raporty.
        run.update(status='PASS', reports=reports)
        publish_marker()
except BaseException:
    run['status'] = 'FAIL'
    publish_marker()
    raise
