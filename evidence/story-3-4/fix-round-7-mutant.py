from pathlib import Path
import subprocess
p=Path('packages/api/src/subscribers/stripe-payment-audit.ts')
original=p.read_bytes()
needle=b'if (isContainerRlsHookScoped(container as never)) {'
assert original.count(needle)==1
try:
 p.write_bytes(original.replace(needle,b'if (false) {',1))
 with open('/tmp/gp34r7-mutant.log','w') as out:
  r=subprocess.run(['pnpm','run','test:unit','entitlement-state-changed-instance-identity','-t','AD-53:','--json','--outputFile=/tmp/gp34r7-mutant.json'],stdout=out,stderr=subprocess.STDOUT)
 print('mutant exit',r.returncode)
finally:
 p.write_bytes(original)
 print('subscriber restored byte-for-byte',p.read_bytes()==original)
