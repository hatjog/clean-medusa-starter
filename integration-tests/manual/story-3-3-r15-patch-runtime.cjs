// Prywatna kopia test-utils: nigdy zapis do współdzielonego node_modules.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

function prepare() {
  const root = path.resolve(__dirname, '../..')
  const installed = path.dirname(require.resolve('@medusajs/test-utils/package.json'))
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-r15-test-utils-'))
  try {
  fs.cpSync(path.join(installed, 'dist'), path.join(target, 'dist'), { recursive: true })
  fs.copyFileSync(path.join(installed, 'package.json'), path.join(target, 'package.json'))
  const dependencies = path.join(target, 'node_modules'); fs.mkdirSync(dependencies)
  for (const directory of [path.join(installed, 'node_modules'), path.resolve(installed, '../..'), path.join(root, 'node_modules')]) {
    for (const name of fs.readdirSync(directory)) {
      if (name.startsWith('.')) continue
      if (name.startsWith('@')) {
        fs.mkdirSync(path.join(dependencies, name), { recursive: true })
        for (const child of fs.readdirSync(path.join(directory, name))) {
          const dest = path.join(dependencies, name, child)
          if (!fs.existsSync(dest)) fs.symlinkSync(fs.realpathSync(path.join(directory, name, child)), dest, 'dir')
        }
      } else if (!fs.existsSync(path.join(dependencies, name))) fs.symlinkSync(fs.realpathSync(path.join(directory, name)), path.join(dependencies, name), 'dir')
    }
  }
  const installedRef = process.env.GP_RUNNER_INSTALLED_PATCH_REF || '0b868830f4892250a8cbc5bc43db4f3827b9a7d7'
  const expected = require('../../packages/api/src/lib/boot/core-boot-patch-integrity.json').filter(entry => entry.package === '@medusajs/test-utils')
  const current = expected.every(entry => crypto.createHash('sha256').update(fs.readFileSync(path.join(installed, entry.file))).digest('hex') === entry.sha256)
  if (current) return target
  const oldPatch = execFileSync('git', ['show', installedRef + ':patches/@medusajs__test-utils@2.14.2.patch'], { cwd: root })
  const oldFile = path.join(target, 'previous.patch'); fs.writeFileSync(oldFile, oldPatch)
  execFileSync('patch', ['--batch', '--fuzz=0', '-R', '-p1', '-i', oldFile], { cwd: target })
  execFileSync('patch', ['--batch', '--fuzz=0', '-p1', '-i', path.join(root, 'patches/@medusajs__test-utils@2.14.2.patch')], { cwd: target })
  fs.unlinkSync(oldFile)
  return target
  } catch (error) { fs.rmSync(target, { recursive: true, force: true }); throw error }
}
module.exports = { prepare }
if (require.main === module) process.stdout.write(prepare() + '\n')
