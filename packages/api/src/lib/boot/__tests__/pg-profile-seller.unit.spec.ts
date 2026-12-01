describe("pg_profile — źródłowy provisioning seller", () => {
  it("bierze kolumny lifecycle, status i indeksy z migracji Mercur 2.1.1", async () => {
    const { sellerPlan } = require("../../../../../../integration-tests/manual/story-3-3-r15-refresh-pg-profile.cjs")
    const plan = await sellerPlan()
    expect(plan.create).toContain('"created_at" timestamptz not null default now()')
    expect(plan.create).toContain('"deleted_at" timestamptz null')
    expect(plan.create).toContain('"status" text')
    expect(plan.additions.join(" ")).toContain('"phone"')
    expect(plan.indexes.join(" ")).toContain('"IDX_seller_handle_unique"')
    expect(plan.sources.every((s: any) => /^[a-f0-9]{64}$/.test(s.sha256))).toBe(true)
  })
})
