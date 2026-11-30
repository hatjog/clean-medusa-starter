import { bootGuardTargets, checkBootInstanceIdentity, evaluateBootInstanceIdentity, readBootMarkersSync } from "../instance-identity-guard"

const target = { database: "gp_mercur_pg_test", address: "127.0.0.1", port: 5432, stack_role: "pg_profile" }
const reads = () => [
  { variable: "DATABASE_URL", ok: true as const, instance_id: "gp-test", target },
  { variable: "GP_AUTH_IDENTITY_DATABASE_URL", ok: true as const, instance_id: "gp-test", login_role: "gp_auth_identity", target, pool_errors: [] as string[] },
]
describe("ADR-276 R2(d) — tożsamość osobnej puli", () => {
  it("odmawia sesji właściciela nawet przy pozornie zgodnej macierzy current_user", () => {
    const r = reads(); r[1].login_role = "owner"
    expect(evaluateBootInstanceIdentity("gp-test", r)).toMatchObject({ code: "GP_MODULE_POOL_ROLE_REFUSED" })
  })
  it("odmawia URL-a właściciela maskowanego opcją SET ROLE przed połączeniem", () => {
    const read = jest.fn(() => reads())
    const url = new URL("postgres://owner@h/db_test")
    url.searchParams.set("options", "-c role=gp_auth_identity")
    expect(checkBootInstanceIdentity({ GP_AUTH_IDENTITY_DATABASE_URL: url.href }, read)).toMatchObject({ code: "GP_MODULE_POOL_ROLE_REFUSED" })
    expect(read).not.toHaveBeenCalled()
  })
  it("wymaga tej samej bazy, serwera, portu i roli stacka", () => {
    expect(evaluateBootInstanceIdentity("gp-test", reads()).allowed).toBe(true)
    for (const key of ["database", "address", "port", "stack_role"] as const) {
      const r: any = reads(); r[1].target = { ...target, [key]: key === "port" ? 5433 : "other" }
      expect(evaluateBootInstanceIdentity("gp-test", r)).toMatchObject({ code: "BOOT_INSTANCE_IDENTITY_MISMATCH" })
    }
  })
  it("odmawia błędu macierzy także poza gp-test", () => {
    const r = reads(); r[1].pool_errors!.push("column_grants")
    r.forEach(row => { row.instance_id = "gp-dev" })
    expect(evaluateBootInstanceIdentity("gp-dev", r)).toMatchObject({ code: "GP_MODULE_POOL_ROLE_REFUSED" })
  })
  it("nie deduplikuje URL-a puli równego URL-owi właściciela", () => {
    const env = { DATABASE_URL: "postgres://h/db_test", GP_AUTH_IDENTITY_DATABASE_URL: "postgres://h/db_test" }
    expect(bootGuardTargets(env)).toHaveLength(2)
    expect(checkBootInstanceIdentity(env, () => [])).toMatchObject({ code: "GP_MODULE_POOL_ROLE_REFUSED" })
  })
  it("proces potomny wykonuje wbudowanego audytora bez zależności TS i bez wycieku URI", () => {
    const unreachable = new URL("postgres://u@127.0.0.1:1/test")
    unreachable.password = "secret" // test-only value; URI evidence must never contain it
    const r = readBootMarkersSync({ GP_AUTH_IDENTITY_DATABASE_URL: unreachable.href })
    expect(r).toEqual([{ variable: "GP_AUTH_IDENTITY_DATABASE_URL", ok: false, error: expect.any(String) }])
    expect(JSON.stringify(r)).not.toContain("secret")
    expect(evaluateBootInstanceIdentity(undefined, r)).toMatchObject({ code: "GP_MODULE_POOL_ROLE_REFUSED" })
  })
})
