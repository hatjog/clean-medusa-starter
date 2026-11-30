// KU-79.25: operator sesji głównej; dwa przypadki na własnym klonie pg_profile.
const { spawnSync } = require('node:child_process')
function runnerEnv(input) {
  const env = { ...input }
  const owner = new URL(env.GP_MERCUR_DATABASE_URL || env.DATABASE_URL)
  const core = new URL(env.GP_CORE_DATABASE_URL)
  // test-utils rozpoznaje lokalny PG po localhost i nie wymusza wtedy SSL.
  for (const url of [owner, core]) {
    if (['127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = 'localhost'
  }
  owner.pathname = '/gp_mercur_pg_test'; core.pathname = '/gp_core_pg_test'
  env.DATABASE_URL = owner.href; env.GP_MERCUR_DATABASE_URL = owner.href; env.GP_CORE_DATABASE_URL = core.href
  env.GP_TEST_RUNNER_TEMPLATE_DATABASE = 'gp_mercur_pg_test'
  env.DB_HOST = owner.hostname; env.DB_PORT = owner.port || '5432'
  env.DB_USERNAME = decodeURIComponent(owner.username); env.DB_PASSWORD = decodeURIComponent(owner.password)
  delete env.PORT
  for (const key of ['GP_WORKFLOW_ENGINE_DATABASE_PASSWORD', 'GP_AUTH_IDENTITY_DATABASE_PASSWORD']) {
    if (!env[key]?.trim()) throw new Error(`${key} is required from the secret store`)
  }
  return env
}
function main() {
  if (process.argv[2] !== '--run') {
    process.stdout.write('Usage: node integration-tests/manual/story-3-3-r9-runner.cjs --run\nPrepared owner-held pg_mercur_pg_test and gp_core_pg_test templates must carry matching pg_profile markers and migrated role grants. No stack is started by this launcher; native runner owns its disposable application and random HTTP port.\n')
    return
  }
  const env = runnerEnv(process.env)
  const result = spawnSync('pnpm', ['run', 'test:integration:http', 'integration-tests/http/story-3-3-runner.spec.ts', ...process.argv.slice(3)], { env, stdio: 'inherit' })
  process.exitCode = result.status ?? 1
}
module.exports = { runnerEnv }
if (require.main === module) {
  try { main() } catch { process.stderr.write('GP_TEST_RUNNER_LAUNCH_REFUSED: verify profile configuration and named role secrets\n'); process.exitCode = 1 }
}
