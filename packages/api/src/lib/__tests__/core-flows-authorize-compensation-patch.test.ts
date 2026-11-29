/**
 * v1.17.0 Story 8.3 (FR-25 T1, AD-71, ADR-270, DW-15-088): local pnpm patch of
 * `@medusajs/core-flows@2.14.2` — compensation of `authorizePaymentSessionStep`.
 *
 * The test reads the INSTALLED `dist/payment/steps/authorize-payment-session.js`,
 * applies `patches/@medusajs__core-flows@2.14.2.patch` to a temporary copy with
 * `patch -p1` (when node_modules is not patched yet) and executes the real
 * compensation function with a fake container. REQUIRES_MORE inputs below
 * are synthetic patch-shape controls, NOT outputs of the production invoke
 * (which throws NOT_ALLOWED in the payment module before StepResponse).
 * This file is a patch-shape control; S1-S4 require the real saga profile.
 *
 * Env `GP_CORE_FLOWS_PATCH_MUTANT=cancel-captured|swallow` substitutes the
 * mutant source — the run MUST be red (M5/M6 patch controls, not saga proof).
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const BACKEND_ROOT = path.resolve(__dirname, "../../../../..")
const PATCH_FILE = path.join(BACKEND_ROOT, "patches/@medusajs__core-flows@2.14.2.patch")
const STEP_REL = "dist/payment/steps/authorize-payment-session.js"

const PATCH_MARK_RETURN = "GP local patch (ADR-270 poprawka 2026-11-28)"
const EARLY_RETURN = `    if (payment.payment_session &&
        payment.payment_session.status === utils_1.PaymentSessionStatus.REQUIRES_MORE) {
        return;
    }
`
const CAPTURED_RETURN = `    if (payment.captured_at || payment.captures?.length > 0) {
        return;
    }
`

function installedStepPath(): string {
  // `package.json` is not exported; main is `dist/index.js` of the package.
  const main = require.resolve("@medusajs/core-flows", { paths: [require.resolve("@medusajs/medusa")] })
  return path.join(path.dirname(main), "..", STEP_REL)
}

function patchedSource(): { original: string; patched: string } {
  const original = fs.readFileSync(installedStepPath(), "utf8")
  if (original.includes(PATCH_MARK_RETURN)) return { original, patched: original }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gp-core-flows-patch-"))
  const target = path.join(tmp, STEP_REL)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, original)
  execFileSync("patch", ["-p1", "--silent", "-i", PATCH_FILE], { cwd: tmp })
  return { original, patched: fs.readFileSync(target, "utf8") }
}

function mutate(src: string, mutant: string | undefined): string {
  if (mutant === "cancel-captured") return src.replace(CAPTURED_RETURN, "")
  if (mutant === "swallow") return src.replace(/\n\s*\/\/ GP local patch \(ADR-270\): propagate[^\n]*\n\s*throw e;/, "")
  return src
}

type Compensate = (payment: unknown, ctx: { container: { resolve: (k: string) => unknown } }) => Promise<unknown>

/** Compiles the step module with the real framework utils and a capturing createStep. */
function loadCompensation(source: string): Compensate {
  const utils = require(require.resolve("@medusajs/framework/utils", { paths: [installedStepPath()] }))
  let compensate: Compensate | null = null
  const workflowsSdk = {
    createStep: (_id: string, _invoke: unknown, comp: Compensate) => {
      compensate = comp
      return () => undefined
    },
    StepResponse: class {},
  }
  const fakeRequire = (id: string) => {
    if (id === "@medusajs/framework/utils") return utils
    if (id === "@medusajs/framework/workflows-sdk") return workflowsSdk
    throw new Error(`unexpected require ${id}`)
  }
  // eslint-disable-next-line no-new-func
  new Function("exports", "require", source)({}, fakeRequire)
  if (!compensate) throw new Error("compensation not captured")
  return compensate
}

function harness(opts: { cancelError?: Error } = {}) {
  const utils = require(require.resolve("@medusajs/framework/utils", { paths: [installedStepPath()] }))
  const cancelled: string[] = []
  const logged: string[] = []
  const container = {
    resolve: (key: string) => {
      if (key === utils.ContainerRegistrationKeys.LOGGER) return { error: (m: string) => logged.push(m) }
      if (key === utils.Modules.PAYMENT) {
        return {
          cancelPayment: async (id: string) => {
            cancelled.push(id)
            if (opts.cancelError) throw opts.cancelError
          },
        }
      }
      throw new Error(`unresolved ${key}`)
    },
  }
  return { container, cancelled, logged, utils }
}

const MUTANT = process.env.GP_CORE_FLOWS_PATCH_MUTANT

describe("Story 8.3 — łatka core-flows: kompensacja authorizePaymentSessionStep (ADR-270)", () => {
  const { original, patched } = patchedSource()
  const underTest = mutate(patched, MUTANT)

  it("syntetyczny REQUIRES_MORE ⇒ cancel nie jest wołany (zachowana semantyka rdzenia, nie dowód S1)", async () => {
    const h = harness()
    const compensate = loadCompensation(underTest)
    await compensate(
      { id: "pay_rm", payment_session: { status: h.utils.PaymentSessionStatus.REQUIRES_MORE } },
      { container: h.container }
    )
    expect(h.cancelled).toEqual([])
  })

  it.each([
    { captured_at: "2026-11-28T00:00:00.000Z", captures: [] },
    { captured_at: null, captures: [{ id: "cap_1" }] },
  ])("płatność pobrana %j ⇒ cancel pominięty; zwrot należy do hooka GP", async (capture) => {
    const h = harness({ cancelError: new Error("Stripe succeeded cannot be cancelled") })
    await loadCompensation(underTest)({ id: "pay_captured", ...capture }, { container: h.container })
    expect(h.cancelled).toEqual([])
    expect(h.logged).toEqual([])
  })

  it("niepobrana AUTHORIZED ⇒ cancelPayment wołany (kontrola kroku dla S2)", async () => {
    const h = harness()
    await loadCompensation(underTest)(
      { id: "pay_auth", payment_session: { status: h.utils.PaymentSessionStatus.AUTHORIZED } },
      { container: h.container }
    )
    expect(h.cancelled).toEqual(["pay_auth"])
  })

  it("AC2: błąd cancelPayment jest zalogowany i propagowany, nie połknięty", async () => {
    const h = harness({ cancelError: new Error("provider_cancel_failed") })
    await expect(
      loadCompensation(underTest)(
        { id: "pay_err" },
        { container: h.container }
      )
    ).rejects.toThrow("provider_cancel_failed")
    expect(h.logged.join("\n")).toContain("Error was thrown trying to cancel payment - pay_err")
  })

  it.each([
    "dist/payment/workflows/process-payment.js",
    "dist/order/workflows/mark-payment-collection-as-paid.js",
  ])("R-6: konsument %s używa wspólnego kroku; błąd kompensacji propaguje się także bez wrappera HTTP", async (consumer) => {
    const packageRoot = path.resolve(path.dirname(installedStepPath()), "../../..")
    expect(fs.readFileSync(path.join(packageRoot, consumer), "utf8")).toMatch(/authorizePaymentSessionStep\)\(/)
    const h = harness({ cancelError: new Error("consumer_cancel_failed") })
    // Rzeczywisty kształt outputu po AUTHORIZED: payment bez payment_session.
    await expect(loadCompensation(underTest)({ id: "pay_consumer" }, { container: h.container }))
      .rejects.toThrow("consumer_cancel_failed")
    expect(h.cancelled).toEqual(["pay_consumer"])
  })

  it("brak płatności ⇒ kompensacja bez wywołania (zachowanie rdzenia)", async () => {
    const h = harness()
    await loadCompensation(underTest)(undefined, { container: h.container })
    expect(h.cancelled).toEqual([])
  })

  it("kontrola ujemna: niezałatany rdzeń 2.14.2 nie woła cancelPayment przy REQUIRES_MORE i połyka błąd", async () => {
    if (original.includes(PATCH_MARK_RETURN)) return // node_modules already patched
    const h = harness({ cancelError: new Error("x") })
    await loadCompensation(original)(
      { id: "pay_rm", payment_session: { status: h.utils.PaymentSessionStatus.REQUIRES_MORE } },
      { container: h.container }
    )
    expect(h.cancelled).toEqual([])
    const h2 = harness({ cancelError: new Error("swallowed") })
    await expect(
      loadCompensation(original)({ id: "p", payment_session: { status: "authorized" } }, { container: h2.container })
    ).resolves.toBeUndefined()
  })

  it("mutanty M5/M6 dają się odróżnić od łatki (cancel pobranej, połknięty błąd)", async () => {
    const er = harness()
    await loadCompensation(mutate(patched, "cancel-captured"))(
      { id: "m5", captured_at: "2026-11-28" },
      { container: er.container }
    )
    expect(er.cancelled).toEqual(["m5"])
    const sw = harness({ cancelError: new Error("lost") })
    await expect(
      loadCompensation(mutate(patched, "swallow"))({ id: "m2", payment_session: null }, { container: sw.container })
    ).resolves.toBeUndefined()
  })

  it("AC5: diff łatki dotyka wyłącznie funkcji kompensującej (jeden plik, jeden hunk)", () => {
    const text = fs.readFileSync(PATCH_FILE, "utf8")
    expect(text.match(/^diff --git /gm)).toHaveLength(1)
    expect(text).toContain(`diff --git a/${STEP_REL} b/${STEP_REL}`)
    expect(text.match(/^@@ /gm)).toHaveLength(1)
    const removed = text.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"))
    const added = text.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    expect(removed).toEqual([])
    expect(added.map((l) => l.slice(1))).toEqual([
      "    // GP local patch (ADR-270 poprawka 2026-11-28): captured payment cannot be cancelled (Stripe succeeded); refund is owned by the workflow's reversal carrier",
      "    if (payment.captured_at || payment.captures?.length > 0) {",
      "        return;",
      "    }",
      "        // GP local patch (ADR-270): propagate the cancelPayment error, never swallow it.",
      "        throw e;",
    ])
    expect(patched).toContain(EARLY_RETURN)
  })
})
