/** Mutanty KU-53.7 powstają wyłącznie w kopiach w katalogu tymczasowym. */
const fs = require('node:fs')
const path = require('node:path')
function copyBackend(source, target, mutant) {
  fs.mkdirSync(target, { recursive: true })
  for (const name of ['packages/api', 'integration-tests/rls-hook-boot', 'integration-tests/test-db-guard.js',
    'medusa-config.ts', 'package.json']) {
    fs.cpSync(path.join(source, name), path.join(target, name), { recursive: true })
  }
  fs.symlinkSync(path.join(source, 'node_modules'), path.join(target, 'node_modules'), 'dir')
  const edits = {
    'registration-return': ['packages/api/src/modules/voucher/loaders/register-store-key-market-context-hook.ts',
      '  registerCoreBootPhases(container', '  return;\n  registerCoreBootPhases(container'],
    'ensure-unreachable': ['packages/api/src/lib/boot/core-boot-phases.ts',
      'await ensureRlsPoolHook(', 'if (false) await ensureRlsPoolHook('],
    'loaders-sliced': ['packages/api/src/modules/voucher/index.ts',
      '    voucherSeedFixturesLoader,\n  ],', '    voucherSeedFixturesLoader,\n  ].slice(0, 1),'],
    'voucher-disabled': ['medusa-config.ts', 'key: "voucher",', 'key: "voucher", disable: true,'],
  }
  let loaderSource
  if (mutant === 'f4-unreachable') {
    // Filename Medusy przy kompilacji zachowuje rozwiązywanie jej zależności.
    // Czytany kod pochodzi wyłącznie z tej kopii.
    loaderSource = path.join(target, 'mutant-medusa-loader.cjs')
    fs.copyFileSync(path.join(source, 'node_modules/@medusajs/medusa/dist/loaders/index.js'), loaderSource)
    edits[mutant] = ['mutant-medusa-loader.cjs', 'await gp.f4(container);', 'if (false) await gp.f4(container);']
  }
  if (mutant) {
    const edit = edits[mutant]
    if (!edit) throw new Error('GP_BOOT_UNKNOWN_MUTANT')
    const file = path.join(target, edit[0])
    const sourceText = fs.readFileSync(file, 'utf8')
    if (!sourceText.includes(edit[1])) throw new Error('GP_BOOT_MUTATION_TARGET_MISSING')
    fs.writeFileSync(file, sourceText.replace(edit[1], edit[2]))
  }
  return loaderSource
}
module.exports = { copyBackend }
if (require.main === module) copyBackend(...process.argv.slice(2))
