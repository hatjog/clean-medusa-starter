type Envelope = { event_type: string; [key: string]: unknown }
type State = { rows: Map<string, Envelope>; snapshots: Map<string, Map<string, Envelope>> }
const states = new WeakMap<object, State>()
function state(owner: object): State {
  let s = states.get(owner)
  if (!s) { s = { rows: new Map(), snapshots: new Map() }; states.set(owner, s) }
  return s
}
export function outboxEvents(owner: object): Envelope[] { return [...state(owner).rows.values()] }

/** Transakcyjny fake SQL outboxu: dowodzi kopert przed COMMIT i wycofania po awarii. */
export function handleStateOutboxSql(owner: object, sql: string, params: readonly unknown[] = []): { rows: never[]; rowCount: number } | null {
  const s = state(owner), text = sql.trim()
  if (text === "BEGIN") s.snapshots.set("transaction", new Map(s.rows))
  if (text.startsWith("SAVEPOINT ")) s.snapshots.set(text.slice(10), new Map(s.rows))
  if (text.startsWith("ROLLBACK TO SAVEPOINT ")) s.rows = new Map(s.snapshots.get(text.slice(22)) ?? [])
  if (text === "ROLLBACK") s.rows = new Map(s.snapshots.get("transaction") ?? [])
  if (text.includes("INSERT INTO domain_event_outbox")) {
    const id = String(params[0])
    if (s.rows.has(id)) return { rows: [], rowCount: 0 }
    s.rows.set(id, JSON.parse(params[6] as string))
    return { rows: [{ outbox_id: id }] as never[], rowCount: 1 }
  }
  if (text.includes("FROM domain_event_outbox") && text.includes("same_envelope")) {
    const prior = s.rows.get(String(params[0]))
    return { rows: (prior ? [{ event_type: prior.event_type, same_envelope: JSON.stringify(prior) === String(params[1]) }] : []) as never[], rowCount: prior ? 1 : 0 }
  }
  return null
}
