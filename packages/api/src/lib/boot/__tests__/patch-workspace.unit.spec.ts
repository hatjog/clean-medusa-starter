import fs from "node:fs"
import path from "node:path"
import yaml from "js-yaml"

const root = path.resolve(__dirname, "../../../../../..")
it("r10: effective pnpm patch map preserves all seven lockfile patches", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  const workspace = yaml.load(fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8")) as any
  const lock = yaml.load(fs.readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8")) as any
  const effective = manifest.pnpm?.patchedDependencies ?? workspace.patchedDependencies
  expect(Object.keys(effective).sort()).toEqual(Object.keys(lock.patchedDependencies).sort())
  expect(Object.keys(effective)).toHaveLength(7)
  expect(manifest.pnpm?.patchedDependencies).toBeUndefined()
  for (const [key, patch] of Object.entries(effective)) {
    expect(patch).toBe(lock.patchedDependencies[key].path)
    expect(fs.existsSync(path.join(root, patch as string))).toBe(true)
  }
})
