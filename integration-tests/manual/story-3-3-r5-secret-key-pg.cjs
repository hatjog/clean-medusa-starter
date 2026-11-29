// Main-session-only PostgreSQL probe; isolated schema, no application keys modified.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const knex = require("knex")
const { authenticate } = require("@medusajs/framework/http")
const { ContainerRegistrationKeys, Modules } = require("@medusajs/framework/utils")
const NativeApiKeyService = require("@medusajs/api-key").default.service
const { installRlsPoolHook } = require("../../packages/api/src/lib/rls-pool-hook.ts")
const { registerSecretApiKeyAuthenticationAdapter } = require("../../packages/api/src/lib/secret-api-key-authentication.ts")

async function main() {
  assert.ok(process.env.GP_R5_EVIDENCE, "GP_R5_EVIDENCE required")
  const out = path.resolve(process.env.GP_R5_EVIDENCE, "r5-secret-key-pg-result.json")
  // A failed rerun must never leave an older PASS as current evidence.
  fs.rmSync(out, { force: true })
  const url = new URL(process.env.DATABASE_URL)
  assert.equal(process.env.GP_INSTANCE_ID, "gp-test")
  assert.ok(url.pathname.endsWith("_test"))
  assert.equal(url.port, "55432")
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname))
  const schema = "story_3_3_r5_" + process.pid
  const setup = knex({ client: "pg", connection: process.env.DATABASE_URL })
  const db = knex({ client: "pg", connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } })
  const secret = await NativeApiKeyService.generateSecretKey()
  const cases = []
  let created = false
  try {
    assert.ok((await setup.raw("SELECT current_database() AS db")).rows[0].db.endsWith("_test"))
    await setup.raw("CREATE SCHEMA ??", [schema]); created = true
    await setup.raw("CREATE TABLE ??.api_key (id text PRIMARY KEY, token text, salt text, redacted text, type text, revoked_at timestamptz, deleted_at timestamptz)", [schema])
    await setup.raw("GRANT USAGE ON SCHEMA ?? TO medusa_store", [schema])
    await setup.raw("GRANT SELECT ON ??.api_key TO medusa_store", [schema])
    const table = () => setup.withSchema(schema).table("api_key")
    await table().insert({ id: "apk_probe", token: secret.hashedToken, salt: secret.salt, redacted: secret.redacted, type: "secret" })
    installRlsPoolHook(db)
    const service = { authenticate: async () => { await db.client.acquireConnection(); return false } }
    const original = service.authenticate
    registerSecretApiKeyAuthenticationAdapter(service, db)
    async function request(token, encoded = false, selectedService = service) {
      const req = { headers: { authorization: "Basic " + (encoded ? Buffer.from(token + ":").toString("base64") : token) }, scope: {
        resolve(key) {
          if (key === Modules.API_KEY) return selectedService
          if (key === ContainerRegistrationKeys.CONFIG_MODULE) return { projectConfig: { http: {} } }
          throw new Error("unexpected scope key")
        }
      } }
      let status = 200, next = false
      const res = { status(value) { status = value; return this }, json() {} }
      await authenticate("user", ["bearer", "session", "api-key"])(req, res, () => { next = true })
      return { status, next, actor: req.auth_context?.actor_id }
    }
    for (const encoded of [false, true]) {
      assert.deepEqual(await request(secret.rawToken, encoded), { status: 200, next: true, actor: "apk_probe" })
      cases.push(encoded ? "valid_basic_base64" : "valid_basic_raw")
    }
    const invalid = secret.rawToken.slice(0, 8) + "0".repeat(53) + secret.rawToken.slice(-6)
    assert.equal((await request(invalid)).status, 401); cases.push("same_redacted_wrong_secret_denied")
    for (const [field, value] of [["revoked_at", new Date(0)], ["deleted_at", new Date(0)], ["type", "publishable"]]) {
      await table().where({ id: "apk_probe" }).update({ [field]: value })
      assert.equal((await request(secret.rawToken)).status, 401)
      await table().where({ id: "apk_probe" }).update({ [field]: field === "type" ? "secret" : null })
      cases.push(field + "_denied")
    }
    await table().where({ id: "apk_probe" }).update({ revoked_at: setup.raw("CURRENT_TIMESTAMP + interval '1 hour'") })
    assert.equal((await request(secret.rawToken)).status, 200); cases.push("future_revocation_still_valid")
    await table().insert({ id: "apk_collision", token: "0".repeat(128), salt: secret.salt, redacted: secret.redacted, type: "secret" })
    assert.equal((await request(secret.rawToken)).actor, "apk_probe"); cases.push("redacted_collision_not_an_authentication_check")
    assert.equal((await request(secret.rawToken, false, { authenticate: original })).status, 401)
    cases.push("mutant_without_adapter_denied")
    await assert.rejects(db.client.acquireConnection(), { error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
    cases.push("unrelated_acquire_denied")
  } finally {
    try { await db.destroy() }
    finally {
      try { if (created) await setup.raw("DROP SCHEMA ?? CASCADE", [schema]) }
      finally { await setup.destroy() }
    }
  }
  const result = { schema: "gp.story-3.3.r5-secret-key-pg/1", verdict: "PASS", cases }
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n")
  console.log(JSON.stringify(result))
}
main().catch(error => {
  console.error(JSON.stringify({ verdict: "FAIL", code: error.code ?? error.name, detail: "R5 secret-key PostgreSQL probe failed; credentials omitted" }))
  process.exitCode = 1
})
