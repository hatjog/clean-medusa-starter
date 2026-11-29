import subprocess,json,hashlib
from pathlib import Path
root=Path.cwd()
base='825834a5f6b56b49362ad1eb5b0b57d93b9c6776'
paths=subprocess.check_output(['git','diff','--name-only','-z',base,'HEAD']).decode().strip('\0').split('\0')
backup={p:(root/p).read_bytes() if (root/p).is_file() else None for p in paths}
assert not subprocess.check_output(['git','status','--porcelain']).strip(), 'Backend must be clean for source baseline'
try:
 for p in paths:
  old=subprocess.run(['git','show',base+':'+p],capture_output=True)
  dest=root/p
  if old.returncode==0:
   dest.parent.mkdir(parents=True,exist_ok=True)
   dest.write_bytes(old.stdout)
  elif dest.exists(): dest.unlink()
 with open('/tmp/gp34r7-sprint-unset.log','w') as log:
  r=subprocess.run(['pnpm','run','test:unit','--json','--outputFile=/tmp/gp34r7-sprint-unset.json'],stdout=log,stderr=subprocess.STDOUT)
 print('sprint baseline unit rc',r.returncode,flush=True)
finally:
 for p,data in backup.items():
  dest=root/p
  if data is not None:
   dest.parent.mkdir(parents=True,exist_ok=True)
   dest.write_bytes(data)
  elif dest.exists(): dest.unlink()
 print('source bytes restored',all((root/p).read_bytes()==d for p,d in backup.items() if d is not None),flush=True)
