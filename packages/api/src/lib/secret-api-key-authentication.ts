/**
 * ADR-253 1(d): one fixed read for native admin secret-key authentication.
 * The app loader replaces only API_KEY.authenticate, before HTTP is served.
 * Basic decoding and auth_context remain in Medusa's authenticate middleware.
 * Native API_KEY.authenticate has no writes (including last_used_at): it reads
 * active secret candidates, verifies scrypt64 and serializes the matching row.
 * The sole installed 2.14.2 caller is framework getApiKeyInfo, which reads id
 * only. This authentication adapter returns {id}, never the stored hash/salt;
 * it is not a general ApiKeyDTO reader. Re-audit the consumer on framework bump.
 * It grants no capability or market assignment to that api-key actor.
 * No grant spans the caller, no shared graph/query method is altered.
 */
import { scrypt, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import { readAuthSecretApiKeysWithoutMarketContext } from "./rls-pool-hook"

const derive = promisify(scrypt)
type Database = Parameters<typeof readAuthSecretApiKeysWithoutMarketContext>[0]
type ApiKeyService = { authenticate: (token: string, context?: unknown) => Promise<unknown> }
const registrations = new WeakMap<ApiKeyService, { db: Database; adapter: ApiKeyService["authenticate"] }>()

export async function authenticateSecretApiKeyWithoutMarketContext(db: Database, token: string): Promise<{ id: string } | false> {
  if (typeof token !== "string" || !token.startsWith("sk_")) return false
  const redacted = [token.slice(0, 6), token.slice(-3)].join("***")
  const rows = await readAuthSecretApiKeysWithoutMarketContext(db, redacted)
  if (!rows) return false
  for (const row of rows) {
    if (typeof row.id !== "string" || !row.id || typeof row.token !== "string" ||
      !/^[a-f0-9]{128}$/.test(row.token) || typeof row.salt !== "string" || !/^[a-f0-9]{32}$/.test(row.salt)) return false
    const inputHash = await derive(token, row.salt, 64) as Buffer
    if (timingSafeEqual(inputHash, Buffer.from(row.token, "hex"))) return { id: row.id }
  }
  return false
}

/** Single service method, bound to its own PG_CONNECTION; safe for concurrent requests. */
export function registerSecretApiKeyAuthenticationAdapter(service: ApiKeyService, db: Database): "registered" | "already-registered" {
  if (!service || typeof service.authenticate !== "function" || !db || typeof db.raw !== "function") {
    throw new Error("GP_SECRET_API_KEY_ADAPTER_INVALID: API_KEY service and PG_CONNECTION are required")
  }
  const existing = registrations.get(service)
  if (existing) {
    if (existing.db !== db || existing.adapter !== service.authenticate) throw new Error("GP_SECRET_API_KEY_ADAPTER_CONFLICT")
    return "already-registered"
  }
  const adapter = (token: string) => authenticateSecretApiKeyWithoutMarketContext(db, token)
  service.authenticate = adapter
  registrations.set(service, { db, adapter })
  return "registered"
}
