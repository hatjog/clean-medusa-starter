const { Client } = require(process.cwd() + "/node_modules/pg")
const fs = require("node:fs"), crypto = require("node:crypto")
const suffix = crypto.randomBytes(4).toString("hex")
const names = ["gp_story_33_r12_" + suffix + "_test", "gp_story_core_33_r12_" + suffix + "_test"]
const file = process.env.GP_R12_SESSION
async function main() {
  const u = new URL(process.env.GP_MERCUR_DATABASE_URL); u.pathname = "/postgres"
  const c = new Client({ connectionString: u.href, connectionTimeoutMillis: 5000 })
  const doc = { names, created: [], status: "NEEDS-LIVE-RUN" }
  try {
    await c.connect()
    await c.query("SET statement_timeout = 10000")
    for (let i = 0; i < names.length; i++) {
      const template = i === 0 ? "gp_mercur_pg_test" : "gp_core_pg_test"
      await c.query(`CREATE DATABASE "${names[i]}" TEMPLATE "${template}"`)
      doc.created.push(names[i])
    }
    doc.status = "CLONED"
  } catch (e) { doc.error_code = e.code || e.name }
  finally { await c.end(); fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n") }
  console.log(JSON.stringify(doc))
  if (doc.status !== "CLONED") process.exitCode = 3
}
main().catch(() => { process.exitCode = 1 })
