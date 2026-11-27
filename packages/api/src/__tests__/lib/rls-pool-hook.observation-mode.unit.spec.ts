/**
 * v1.17.0 Story 3.1 (FR-2, AD-53 rule 2): observation mode of the RLS pool hook.
 * AC1 — a context-less acquisition is RECORDED (surface, caller, process mode), not refused.
 * AC2 — KU-53.9: no flag / no `*_test` / no marker / marker not `live` → start refused.
 */
import {
  RLS_OBSERVATION_MODE_ENV,
  RLS_OBSERVATION_MODE_REFUSED,
  RLS_OBSERVATION_OUT_ENV,
  RlsMarketContextRequiredError,
  RlsObservationModeRefusedError,
  RlsObservationRecorder,
  _resetRlsPoolHook,
  assertRlsObservationModeAllowed,
  evaluateRlsObservationModeGuard,
  installRlsPoolHook,
  runWithObservedSurface,
  type ObservationFragment,
  type RlsObservationModeGrant,
} from "../../lib/rls-pool-hook";
import { marketContextStorage } from "../../lib/market-context";

const OK_ENV = { [RLS_OBSERVATION_MODE_ENV]: "1", [RLS_OBSERVATION_OUT_ENV]: "/tmp/x.json" };

function harness() {
  const connection = { query: jest.fn().mockResolvedValue(undefined), end: jest.fn() };
  const client = {
    acquireConnection: jest.fn().mockResolvedValue(connection),
    releaseConnection: jest.fn().mockResolvedValue(undefined),
    destroyRawConnection: jest.fn().mockResolvedValue(undefined),
  };
  return { connection, client, pg: { client } };
}

function markerQuery(db: string | null, role: string | null, markerError?: { code?: string }) {
  return jest.fn(async (sql: string) => {
    if (sql.includes("current_database")) return { rows: db === null ? [] : [{ name: db }] };
    if (markerError) throw markerError;
    return { rows: role === null ? [] : [{ stack_role: role }] };
  });
}

describe("RLS hook observation mode — guard KU-53.9 (AC2)", () => {
  it.each([
    ["no flag", {}, "gp_mercur_test", "live", "flag_missing"],
    ["flag not exactly 1", { [RLS_OBSERVATION_MODE_ENV]: "true" }, "gp_mercur_test", "live", "flag_missing"],
    ["database without _test", OK_ENV, "gp_mercur", "live", "database_not_test"],
    ["no marker", OK_ENV, "gp_mercur_test", null, "stack_marker_missing"],
    ["negative marker (pg_profile)", OK_ENV, "gp_mercur_test", "pg_profile", "stack_role_not_live"],
    ["negative marker (unknown)", OK_ENV, "gp_mercur_test", "dev", "stack_role_not_live"],
  ])("%s → refused", async (_name, env, db, role, reason) => {
    expect(evaluateRlsObservationModeGuard({ env, databaseName: db, stackRole: role })).toEqual({
      allowed: false,
      reason,
    });
    const err = await assertRlsObservationModeAllowed(
      markerQuery(db, role),
      env,
      new RlsObservationRecorder()
    ).catch((e) => e);
    expect(err).toBeInstanceOf(RlsObservationModeRefusedError);
    expect(err.error_code).toBe(RLS_OBSERVATION_MODE_REFUSED);
    expect(err.control).toBe("KU-53.9");
    expect(err.reason).toBe(reason);
  });

  it("missing marker schema (42P01) = no marker → refused", async () => {
    const err = await assertRlsObservationModeAllowed(
      markerQuery("gp_mercur_test", null, { code: "42P01" }),
      OK_ENV,
      new RlsObservationRecorder()
    ).catch((e) => e);
    expect(err.reason).toBe("stack_marker_missing");
  });

  it("unreadable marker (other error) → refused, never unverified", async () => {
    const err = await assertRlsObservationModeAllowed(
      markerQuery("gp_mercur_test", null, { code: "28P01" }),
      OK_ENV,
      new RlsObservationRecorder()
    ).catch((e) => e);
    expect(err.reason).toBe("stack_marker_unreadable");
  });

  it("no output fragment path → refused", async () => {
    const err = await assertRlsObservationModeAllowed(
      markerQuery("gp_mercur_test", "live"),
      { [RLS_OBSERVATION_MODE_ENV]: "1" },
      new RlsObservationRecorder()
    ).catch((e) => e);
    expect(err.reason).toBe("observation_out_missing");
  });

  it("hand-made grant is refused by the hook (not a guard verdict)", () => {
    _resetRlsPoolHook();
    const h = harness();
    const forged = { recorder: new RlsObservationRecorder(), database: "x_test" } as RlsObservationModeGrant;
    expect(() => installRlsPoolHook(h.pg, undefined, { observation: forged })).toThrow(
      RlsObservationModeRefusedError
    );
  });
});

describe("RLS hook observation mode — records, does not refuse (AC1)", () => {
  beforeEach(() => _resetRlsPoolHook());

  it("context-less acquisition is recorded with surface, caller and process mode", async () => {
    const h = harness();
    const fragments: ObservationFragment[] = [];
    const recorder = new RlsObservationRecorder((f) => fragments.push(f), "gp_mercur_test");
    const grant = await assertRlsObservationModeAllowed(markerQuery("gp_mercur_test", "live"), OK_ENV, recorder);
    installRlsPoolHook(h.pg, undefined, { observation: grant });

    const conn = await runWithObservedSurface("GET /admin/stores", () => h.client.acquireConnection());
    expect(conn).toBe(h.connection);
    // Not hooked: no SET ROLE, no market variable, not destroyed.
    expect(h.connection.query).not.toHaveBeenCalled();
    expect(h.client.destroyRawConnection).not.toHaveBeenCalled();

    const frag = recorder.toFragment();
    expect(frag.class).toBe("observation");
    expect(frag.surfaces).toHaveLength(1);
    expect(frag.surfaces[0].name).toBe("GET /admin/stores");
    expect(frag.surfaces[0].detail.callers[0]).toMatch(/observation-mode\.unit\.spec/);
    expect(frag.surfaces[0].detail.process_modes).toEqual([process.env.MEDUSA_WORKER_MODE || "shared"]);
    expect(fragments).toHaveLength(1);
  });

  it("acquisition inside a market context is still hooked (observation changes only the context-less branch)", async () => {
    const h = harness();
    const recorder = new RlsObservationRecorder();
    const grant = await assertRlsObservationModeAllowed(markerQuery("gp_mercur_test", "live"), OK_ENV, recorder);
    installRlsPoolHook(h.pg, undefined, { observation: grant });
    await marketContextStorage.run({ market_id: "bonbeauty", instance_id: "gp-test" } as never, () =>
      h.client.acquireConnection()
    );
    expect(h.connection.query).toHaveBeenCalledWith("SET ROLE medusa_store");
    expect(recorder.toFragment().surfaces).toHaveLength(0);
  });

  it("without observation grant the same acquisition is refused (fail-closed unchanged)", async () => {
    const h = harness();
    installRlsPoolHook(h.pg);
    await expect(h.client.acquireConnection()).rejects.toBeInstanceOf(RlsMarketContextRequiredError);
  });

  it("fragment is deterministic: sorted surfaces, deduplicated callers, counted", () => {
    const r = new RlsObservationRecorder();
    r.record({ surface: "job:b", caller: "c2", process_mode: "worker" });
    r.record({ surface: "job:a", caller: "c1", process_mode: "shared" });
    r.record({ surface: "job:b", caller: "c2", process_mode: "worker" });
    const f = r.toFragment();
    expect(f.surfaces.map((s) => s.name)).toEqual(["job:a", "job:b"]);
    expect(f.surfaces[1].detail).toEqual({ callers: ["c2"], process_modes: ["worker"], count: 2 });
  });
});
