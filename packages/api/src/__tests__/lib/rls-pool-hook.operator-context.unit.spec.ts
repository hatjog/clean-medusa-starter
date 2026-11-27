/**
 * v1.17.0 Story 3.2 AC1 (AD-78, ADR-268) — operator context as the THIRD,
 * closed state of the RLS pool hook: SQL sequence on the connection, the closed
 * set of three states, the audit record of every entry, and the denials.
 */
import {
  _resetRlsPoolHook,
  currentRlsHookState,
  installRlsPoolHook,
  OperatorContextDeniedError,
  RLS_HOOK_STATES,
  runInOperatorContext,
  type OperatorContextAuditEntry,
} from "../../lib/rls-pool-hook"
import { marketContextStorage } from "../../lib/market-context"
import { operatorAuthMiddleware, type OperatorAuthContext } from "../../middlewares/with-operator-auth"
import { runOperatorRoute, OPERATOR_ENTRY_MATCHERS } from "../../api/middlewares/operator"

function createHarness() {
  const connection = {
    query: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue(undefined),
  }
  const client = {
    acquireConnection: jest.fn().mockResolvedValue(connection),
    releaseConnection: jest.fn().mockResolvedValue(undefined),
    destroyRawConnection: jest.fn().mockResolvedValue(undefined),
  }
  return { client, connection, pgConnection: { client }, logger: { error: jest.fn(), info: jest.fn() } }
}

/** A verified context exactly as `operatorAuthMiddleware` emits it. */
async function verifiedOperator(actorId = "user_01OPERATOR"): Promise<{ req: Record<string, unknown>; auth: OperatorAuthContext }> {
  const req: Record<string, unknown> = {
    auth_context: { actor_id: actorId, actor_type: "user" },
    scope: { resolve: () => ({ info: jest.fn() }) },
    method: "GET",
    path: "/admin/operator/inbox",
  }
  const next = jest.fn()
  await operatorAuthMiddleware(req as never, { status: jest.fn().mockReturnThis(), json: jest.fn() } as never, next)
  expect(next).toHaveBeenCalled()
  return { req, auth: req.operatorAuth as OperatorAuthContext }
}

describe("Story 3.2 AC1 — operator context (third hook state)", () => {
  beforeEach(() => _resetRlsPoolHook())

  it("hook ma dokładnie trzy stany (zamknięty zbiór)", () => {
    expect([...RLS_HOOK_STATES]).toEqual(["market_context", "operator_context", "named_exception"])
    expect(Object.isFrozen(RLS_HOOK_STATES)).toBe(true)
  })

  it("SET ROLE medusa_market_ops + trzy set_config z aktorem-osobą; release resetuje stan", async () => {
    const h = createHarness()
    installRlsPoolHook(h.pgConnection, h.logger)
    const { auth } = await verifiedOperator()
    const audit: OperatorContextAuditEntry[] = []
    let state: string | null = null
    await runInOperatorContext(
      { operatorAuth: auth, route: "GET /admin/operator/inbox", instanceId: "gp_test", audit: (e) => { audit.push(e) } },
      async () => {
        state = currentRlsHookState()
        const conn = await h.client.acquireConnection()
        await h.client.releaseConnection(conn)
      }
    )
    expect(state).toBe("operator_context")
    expect(h.connection.query.mock.calls).toEqual([
      ["SET ROLE medusa_market_ops"],
      ["SELECT set_config('app.gp_instance_id', $1, false)", ["gp_test"]],
      ["SELECT set_config('app.gp_operator_scope', $1, false)", ["global"]],
      ["SELECT set_config('app.gp_actor_id', $1, false)", ["user_01OPERATOR"]],
      ["RESET app.gp_actor_id"],
      ["RESET app.gp_operator_scope"],
      ["RESET app.gp_instance_id"],
      ["RESET ROLE"],
    ])
    expect(h.client.destroyRawConnection).not.toHaveBeenCalled()
    // wiersz audytu: aktor, trasa, czas, instancja
    expect(audit).toHaveLength(1)
    expect(audit[0]).toEqual({
      event: "operator_context_entry",
      actor_id: "user_01OPERATOR",
      route: "GET /admin/operator/inbox",
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      instance_id: "gp_test",
    })
  })

  it("kontekst rynku zagnieżdżony w operatorskim wygrywa (zasięg wąski AA-3)", async () => {
    const h = createHarness()
    installRlsPoolHook(h.pgConnection, h.logger)
    const { auth } = await verifiedOperator()
    await runInOperatorContext(
      { operatorAuth: auth, route: "GET /admin/recovery", instanceId: "gp_test", audit: () => undefined },
      async () => {
        await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp_test" }, async () => {
          await h.client.acquireConnection()
        })
      }
    )
    expect(h.connection.query).toHaveBeenNthCalledWith(1, "SET ROLE medusa_store")
  })

  it("job/subscriber bez zweryfikowanego operatorAuth → odmowa (KU-78.2)", async () => {
    const forged = Object.freeze({ actor_id: "user_x", actor_type: "user" })
    await expect(
      runInOperatorContext({ operatorAuth: forged, route: "job", instanceId: "gp_test", audit: () => undefined }, async () => 1)
    ).rejects.toMatchObject({ reason: "operator_auth_not_verified" })
    await expect(
      runInOperatorContext({ operatorAuth: undefined, route: "subscriber", instanceId: "gp_test", audit: () => undefined }, async () => 1)
    ).rejects.toBeInstanceOf(OperatorContextDeniedError)
  })

  it("wejście bez zapisu audytu → odmowa, praca nie biegnie (KU-78.6)", async () => {
    const { auth } = await verifiedOperator()
    const work = jest.fn()
    await expect(
      runInOperatorContext(
        { operatorAuth: auth, route: "GET /admin/recovery", instanceId: "gp_test", audit: () => { throw new Error("down") } },
        work
      )
    ).rejects.toMatchObject({ reason: "audit_write_failed" })
    await expect(
      runInOperatorContext({ operatorAuth: auth, route: "GET /admin/recovery", instanceId: "gp_test", audit: undefined as never }, work)
    ).rejects.toMatchObject({ reason: "missing_audit_sink" })
    expect(work).not.toHaveBeenCalled()
  })

  it("brak instancji / wejście z kontekstu rynku → odmowa", async () => {
    const { auth } = await verifiedOperator()
    await expect(
      runInOperatorContext({ operatorAuth: auth, route: "r", instanceId: null, audit: () => undefined }, async () => 1)
    ).rejects.toMatchObject({ reason: "invalid_instance_id" })
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp_test" }, async () => {
      await expect(
        runInOperatorContext({ operatorAuth: auth, route: "r", instanceId: "gp_test", audit: () => undefined }, async () => 1)
      ).rejects.toMatchObject({ reason: "nested_in_market_context" })
    })
  })

  it("poza kontekstem połączenie nadal odmówione (dwa pozostałe stany bez zmian)", async () => {
    const h = createHarness()
    installRlsPoolHook(h.pgConnection, h.logger)
    await expect(h.client.acquireConnection()).rejects.toMatchObject({ error_code: "GP_RLS_MARKET_CONTEXT_REQUIRED" })
    expect(currentRlsHookState()).toBeNull()
  })

  it("runOperatorRoute bierze aktora z req.operatorAuth i zapisuje audyt przez logger", async () => {
    const h = createHarness()
    installRlsPoolHook(h.pgConnection, h.logger)
    const { req } = await verifiedOperator("user_02PERSON")
    const audit: OperatorContextAuditEntry[] = []
    await runOperatorRoute(req as never, async () => { await h.client.acquireConnection() }, {
      instanceId: "gp_test",
      audit: (e) => { audit.push(e) },
    })
    expect(audit[0]).toMatchObject({ actor_id: "user_02PERSON", route: "GET /admin/operator/inbox" })
    expect(h.connection.query).toHaveBeenNthCalledWith(4, "SELECT set_config('app.gp_actor_id', $1, false)", ["user_02PERSON"])
    expect([...OPERATOR_ENTRY_MATCHERS]).toEqual(["/admin/operator/*", "/admin/recovery"])
  })
})
