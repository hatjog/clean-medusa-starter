import { readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { Migration } from "@medusajs/framework/mikro-orm/migrations"

const modules = join(__dirname, "../modules")
const migrations = readdirSync(modules, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    const directory = join(modules, entry.name)
    if (!readdirSync(directory).includes("migrations")) return []
    return readdirSync(join(directory, "migrations"))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
      .map((file) => join(directory, "migrations", file))
  })
  .sort()

describe("Story 4.2 R4 — odkrywanie migracji jak CustomDBMigrator Medusy", () => {
  it("inwentarz migracji GP jest niepusty", () => {
    expect(migrations.length).toBeGreaterThan(0)
  })

  it.each(migrations.map((file) => [relative(modules, file), file]))(
    "%s: pierwszy eksport jest konstruktorem Migration",
    (_name, file) => {
      // CustomDBMigrator.resolve wybiera Object.values(module)[0], bez filtrowania.
      // Bezpośredni import klasy w teście PG omija ten kontrakt discovery.
      const exports = require(file)
      const first = Object.values(exports)[0] as new (driver: never, config: never) => Migration
      expect(typeof first).toBe("function")
      expect(first.prototype).toBeInstanceOf(Migration)
      expect(new first({} as never, {} as never)).toBeInstanceOf(Migration)
      if (file.endsWith("1779022000000_create_domain_event_outbox.ts")) {
        expect(Object.keys(exports)).toEqual(["Migration1779022000000"])
      }
    }
  )
})
