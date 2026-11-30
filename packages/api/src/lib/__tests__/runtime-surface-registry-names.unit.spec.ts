/**
 * v1.17.0 Story 3.1 fix round 3 (HIGH): one canonical job/subscriber name on
 * both sides of KU-53.8. The runtime registry knows jobs by `config.name`
 * (`job-<name>` workflow) and subscribers by `subscriberId`; the static
 * inventory (`startowy.json`) names them after the FILE
 * (`job:gp:<stem>`, `subscriber:gp:<stem>`). Measured on the REAL GP job and
 * subscriber modules and the REAL tracked `startowy.json`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { collectRuntimeSurfaceRegistry, jobSubscriberNameMap, subscriberIdOf } from "../runtime-surface-registry";

const SRC = join(__dirname, "..", "..");
const REPO = join(SRC, "..", "..", "..", "..", "..");
// Integracja 4.2 × 3.1/3.5 (2026-11-29): inwentarzem KU-53.8 jest ZŁOŻONA populacja
// (startowy + fragmenty, np. `money-path-outbox` z nowym jobem przekaźnika 4.2), nie sam
// fragment startowy. Każdy plik bez wpisu w populacji nadal daje czerwień.
const STARTOWY = join(
  REPO,
  "_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/populacje/sm-1-powierzchnie.json"
);

function startowyNames(prefix: string): string[] {
  const frag = JSON.parse(readFileSync(STARTOWY, "utf8")) as { surfaces: Array<{ name: string }> };
  return frag.surfaces.map((s) => s.name).filter((n) => n.startsWith(prefix)).sort();
}

function stems(kind: string): string[] {
  return readdirSync(join(SRC, kind))
    .filter((n) => /\.(ts|js)$/.test(n) && !n.endsWith(".d.ts"))
    .map((n) => n.replace(/\.(ts|js)$/, ""))
    .filter((s) => s !== "index")
    .sort();
}

describe("job/subscriber canonical names (fix round 3, KU-53.8 join)", () => {
  const map = jobSubscriberNameMap([{ producer: "gp", dir: SRC }]);

  it("every real GP job file maps config.name → the inventory name job:gp:<stem>", () => {
    expect([...map.jobs.values()].sort()).toEqual(stems("jobs").map((s) => `job:gp:${s}`));
    expect([...map.jobs.values()].sort()).toEqual(startowyNames("job:gp:"));
  });

  it("every real GP subscriber file maps subscriberId → subscriber:gp:<stem>", () => {
    expect([...map.subscribers.values()].sort()).toEqual(stems("subscribers").map((s) => `subscriber:gp:${s}`));
    expect([...map.subscribers.values()].sort()).toEqual(startowyNames("subscriber:gp:"));
  });

  it("the runtime registry, fed by what the process registers, emits ONLY inventory names", () => {
    const reg = collectRuntimeSurfaceRegistry({ adminCoreRollout: "off",
      router: { stack: [] },
      sources: [],
      surfaceSources: [{ producer: "gp", dir: SRC }],
      workflows: { getWorkflows: () => new Map([...map.jobs.keys()].map((n) => [`job-${n}`, {}])) },
      eventBus: { eventToSubscribersMap: new Map([["e", [...map.subscribers.keys()].map((id) => ({ id }))]]) },
    });
    const inventory = new Set([...startowyNames("job:"), ...startowyNames("subscriber:")]);
    expect(reg.surfaces.length).toBe(map.jobs.size + map.subscribers.size);
    expect(reg.surfaces.filter((n) => !inventory.has(n))).toEqual([]);
    expect(reg.counts["job:unmapped"]).toBeUndefined();
  });

  it("an id without a file stays job:<id>/subscriber:<id> (KU-53.8 names it, never hidden)", () => {
    const reg = collectRuntimeSurfaceRegistry({ adminCoreRollout: "off",
      router: { stack: [] },
      sources: [],
      surfaceSources: [],
      workflows: { getWorkflows: () => new Map([["job-ghost", {}]]) },
      eventBus: { eventToSubscribersMap: new Map([["e", [{ id: "ghost-sub" }]]]) },
    });
    expect(reg.surfaces).toEqual(["job:ghost", "subscriber:ghost-sub"]);
    expect(reg.counts).toEqual({ "job:unmapped": 1, "subscriber:unmapped": 1 });
  });

  it("subscriberId follows SubscriberLoader.inferIdentifier", () => {
    async function voucherLiveIssueSubscriber() {}
    expect(subscriberIdOf("f", { config: { context: { subscriberId: "explicit" } } })).toBe("explicit");
    expect(subscriberIdOf("voucher-live-issue", { default: voucherLiveIssueSubscriber })).toBe(
      "voucher-live-issue-subscriber"
    );
    const anonymous = [async () => {}][0]; // no inferred name
    expect(subscriberIdOf("my_file", { default: anonymous })).toBe("my-file");
  });
});


describe("ADR-277 KU-277.6 runtime rollout carrier", () => {
  it("missing rollout state is a named producer_error", () => {
    expect(() => collectRuntimeSurfaceRegistry({})).toThrow("admin_core_rollout_missing")
  })
  it.each(["on", "off"] as const)("runtime registry records %s", (state) => {
    const registry = collectRuntimeSurfaceRegistry({ adminCoreRollout: state, sources: [], workflows: null })
    expect(registry.admin_core_rollout).toBe(state)
  })
})
