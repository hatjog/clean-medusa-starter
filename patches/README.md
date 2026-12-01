# Local pnpm patches

This directory holds GP-local upstream patches managed via `pnpm patch` /
`pnpm patch-commit`. Patches are activated via `patchedDependencies` in
`pnpm-workspace.yaml` and applied automatically on `pnpm install`.

**Policy reference:** `specs/constitution/upstream-policy.md`.
Mercur/Medusa bugs are solved by GP-owned fork commits or local `pnpm patch`
records. GP does not file public Mercur/Medusa issues or block stories on
external fixes.

---

## Active patches

### `@medusajs__core-flows@2.14.2.patch`

| Field | Value |
|---|---|
| **Target** | `@medusajs/core-flows@2.14.2` |
| **Author** | GP v1.17.0 Story 8.3 (FR-25 T1, AD-71, ADR-270), 2026-11-28 |
| **Story** | `8-3-latka-core-flows-cancel-na-requires-more` |
| **Bug surface** | Compensation of `authorizePaymentSessionStep` swallows a `cancelPayment` error after `logger.error`, so the saga can report successful compensation while the authorization stays alive (DW-15-088). The original REQUIRES_MORE early return is unreachable on the real 2.14.2 invoke path; see reachability below and DW-15-504. |
| **Fix** | Compensation function ONLY (ADR-270 amendment Accepted 2026-11-28): preserve the original REQUIRES_MORE early return byte for byte; skip cancellation when `captured_at` or `captures` indicates capture; after `logger.error(...)`, re-throw cancellation errors (`throw e;`). The GP `beforePaymentAuthorization` hook owns captured-payment reversal: direct `paymentModule.refundPayment` for the remaining amount, then delete/create session. Hook and HTTP wrapper persist failures and use durable `deliverAlert` (8.1). |
| **GP tracking** | ADR-270, DW-15-088; local pnpm patch, no upstream issue (`specs/constitution/upstream-policy.md`). Declared ONLY in `pnpm-workspace.yaml` `patchedDependencies`. Integrity guard: `_grow/tools/validate_platform_boot_guards.py` member `framework-patch-guard`. Lockfile entry prepared by hand in Story 8.3 (no `pnpm install` in the story worktree); `pnpm install --frozen-lockfile` verification belongs to the main session (S2-R1). |
| **Lockfile hash** | `cfee73104032eeb64875c9d54c45af382a639038a7f3d0eddf6b66eb58e8d71c` |
| **Expiry condition** | Remove/revise only after native cancellation-error propagation and compatible captured-payment reversal, or on core-flows bump > 2.14.2 (re-verify with the integrity guard and real S1-S4 saga tests). Premise 1a was withdrawn by PO on 2026-11-28; DW-15-504 remains open pending PG/live evidence. |
| **Last verified** | 2026-11-28 (Story 8.3 R1: patch applied with `patch -p1` to a temporary copy of installed 2.14.2; exact hunk/added-lines controls and captured-cancel / swallowed-error mutants. These controls are not S1-S4 product proof. Installed-patch frozen-lockfile and smoke remain NEEDS-LIVE-RUN, DW-15-505) |
| **Regression test** | `packages/api/src/lib/__tests__/core-flows-authorize-compensation-patch.test.ts`, `packages/api/src/api/middlewares/__tests__/cart-completion-authorization-guard.test.ts` (Story 8.3 block) |

---

#### Story 8.3 — reachability and consumers (fix 2026-11-28)

The original `REQUIRES_MORE` return is restored byte for byte. Its removal
was a dead mechanism (withdrawn ADR-270 premise 1a): on the real payment-module
path, `authorizePaymentSession` throws `NOT_ALLOWED` before the step can return
`StepResponse`; the HTTP route answers 400, not a `PAYMENT_REQUIRES_MORE_ERROR`
cart response. Workflows-sdk passes only `stepArguments.invoke[stepName]?.output`
to compensation, so absent output exits at `if (!payment)`. The AUTHORIZED
snapshot includes `payment.captures`, without `payment.payment_session`.
The synthetic REQUIRES_MORE control preserves upstream semantics; it is not
proof of checkout retry. Removing/restoring that dead early return does not
change the real 3DS saga result. Product evidence is S1-S4 in the dedicated PG
profile plus Stripe S1/S3 live runs (DW-15-504 remains open until PASS).

Captured payments cannot be cancelled in Stripe. The patch skips that cancel;
the GP hook `complete-cart-split-orders-captured-payment-reversal.ts` performs
the refund through `paymentModule.refundPayment` directly (the refund workflow
step swallows provider errors and must not be used). It refunds only amount
minus existing refunds and recreates the session only after verified refund
success. Session deletion depends on GP `payment-stripe-multi-market`
`deletePayment` tolerating PI `succeeded` (covered by provider tests); the
upstream provider alone does not satisfy this contract. Automatic capture is
a permanent GP choice with a configuration regression test. A failed session
recreation after refund is reported separately from a failed refund.

The effective production change is propagation of `cancelPayment` errors after
AUTHORIZED. This shared step also runs in `processPaymentWorkflow`
(`dist/payment/workflows/process-payment.js`, payment webhook) and
`markPaymentCollectionAsPaid` (`dist/order/workflows/mark-payment-collection-as-paid.js`,
admin). Both now propagate compensation failure to their orchestrator. The GP
HTTP cart wrapper does not cover these consumers, so this patch alone adds no
`money_path_compensation_failure` / `alert_delivery` row on either path.
Durable reporting for other saga paths belongs to Story 8.4 (DW-15-089);
Story 8.3 does not claim it. The R-6 tests identify both installed consumers
and verify the shared compensation propagates an error for payment without
a `payment_session` relation; they do not run the full workflows.

---

### `@medusajs__framework@2.14.2.patch`

| Field | Value |
|---|---|
| **Target** | `@medusajs/framework@2.14.2` (obie fizyczne kopie peer w `node_modules/.pnpm` dostaja ten sam patch_hash) |
| **Author** | GP v1.17.0 Story 2.2 (FR-1a, ADR-251), 2026-11-23 |
| **Story** | `2-2-latka-frameworka-store-od-drugiego-zadania` |
| **Bug surface** | `ApiLoader.load()` registers core `ensurePublishableApiKeyMiddleware` on `/store` before project middlewares; its `query.graph(api_key)` runs without market context, so under the RLS pool hook every `/store/*` from the second request answers 500 (`missing_market_context`, DW-15-385). |
| **Fix** | `dist/http/router.js`: static marker `ApiLoader.__gpStoreKeyContextPatch = "gp-store-key-context@1"`; `_applyStorePublishableKeyMiddleware` wraps the core middleware with `ApiLoader.__gpStoreKeyContextHook` BEFORE the `traceMiddleware` branching; no registered hook -> `load()` throws `GP_STORE_KEY_HOOK_NOT_REGISTERED`. Hook: `packages/api/src/lib/store-key-market-context-hook.ts`; registration + guard (`GP_FRAMEWORK_PATCH_MISSING`): `packages/api/src/lib/framework-patch-guard.ts`, seat `packages/api/src/modules/voucher/loaders/register-store-key-market-context-hook.ts`. |
| **GP tracking** | ADR-251, DW-15-385; local pnpm patch, no upstream issue (`specs/constitution/upstream-policy.md`). Declared ONLY in `pnpm-workspace.yaml` `patchedDependencies` — the `package.json` `pnpm.patchedDependencies` duplicate was removed in v1.17.0 Story 2.4 (FR-1b); measured there: `pnpm install --lockfile-only` with the workspace-only seat (pnpm 10.33.0) keeps both lockfile `patchedDependencies` entries with unchanged hashes. Integrity guard: `_grow/tools/validate_platform_boot_guards.py` member `framework-patch-guard`. |
| **Lockfile hash** | `6f7b58dc7a02b380dcb2640e3c083c16b0bc0d7c84f108a000fa89bd1994a9cf` |
| **Expiry condition** | Remove when Medusa resolves the publishable key without a market-less ORM read under GP RLS, or on framework bump > 2.14.2 (re-verify with integrity guard, Story 2.4). |
| **Last verified** | 2026-11-23 (Story 2.2: `pnpm install --frozen-lockfile --offline --ignore-scripts` on a scratch copy of the manifests; `framework-patch-guard.test.ts` applies this file to the installed 2.14.2 `router.js`) |
| **Regression test** | `packages/api/src/lib/__tests__/framework-patch-guard.test.ts` (KU-52.2..KU-52.6), `packages/api/src/lib/__tests__/store-key-market-context-hook.test.ts` (KU-52.7, KU-52.8, KU-52.13) |

---

### `@mercurjs__core@2.1.1.patch`

| Field | Value |
|---|---|
| **Target** | `@mercurjs/core@2.1.1` |
| **Author** | GP Sprint 1 (Story 1.10 Robert Opcja 1, 2026-05-02) |
| **Story** | `v160-1-7-1-mercur-1-2-schema-port-physical-drops` (Layer B); `v1.10.0-2.5-mercur-seller-localized-content` (Layer B Seller translations) |
| **Bug surface** | Storefront `/store/products` returns 500 (MikroORM CriteriaNode crash) when `applySellerVisibilityFilter` injects `filterableFields.seller.status` (or even `seller_id`) because `Product.seller` is a module link, not direct ORM relation. Mercur 2.1.1 also exposes Seller `name` and `description` as plain text DML fields, so Medusa Translation Module will not accept Seller translation settings for those fields unless the model marks them translatable. Mercur store seller routes call `query.graph` without `locale`, so localized values would not be selected even when the Translation Module is active. |
| **Fix** | Rewrite middleware async: pre-fetch open seller IDs + their products via `query.graph` link traversal, collect visible product IDs, filter by `Product.id $in [...]`. Refined in cleanup-11 (Story 8.8 AC6) — earlier seller_id filter still crashed CriteriaNode. Mark Seller `name` and `description` with native `.translatable()` so GP can register localized seller name/bio content through Translation Module without inventing non-existent `bio`/`services` columns. Pass `req.locale` to Mercur store seller list/detail `query.graph` calls. |
| **GP tracking** | Local pnpm patch record; no external Mercur/Medusa issue per `specs/constitution/upstream-policy.md`. |
| **Expiry condition** | Remove when Mercur ≥ 2.2.0 ships native visibility fix and Seller DML fields are natively translatable; verify by reverting patch + running `__tests__/patches/mercur-core-visibility-filter.integration.spec.ts` and `__tests__/patches/mercur-core-seller-translation.unit.spec.ts` |
| **Lockfile hash** | `140a8c80aef78a07b1a649ef9fd115b5558bd4e8563fae75fc322cb2b49b70a2` |
| **Last verified** | 2026-11-27 (v1.17.0 Story 2.4 re-verification against the lockfile pin `@mercurjs/core@2.1.1` and the hash above: `pnpm run test:patches` — `mercur-core-visibility-filter.integration.spec.ts` + `mercur-core-seller-translation.unit.spec.ts`, 13/13 passed under pnpm 10.33.0; previous verification 2026-05-27, Story 2.5) |
| **Regression test** | `__tests__/patches/mercur-core-visibility-filter.integration.spec.ts` — covers cleanup-11 link-traversal shape, sentinel, both Mercur 1.x and cleanup-2 crash guards, and explicit `take: 10000` pagination cap (B-2 latent scaling fix). `__tests__/patches/mercur-core-seller-translation.unit.spec.ts` — guards Seller `name`/`description` native translatable metadata and `req.locale` propagation in the patch and installed Mercur DML model. |
| **Patch shape note** | Compiled `.medusa/server/.../middlewares.js` is intentionally rewritten without the trailing `//# sourceMappingURL=...` comment + final newline. Node CJS does not consume the sourcemap; preserving the omission stabilizes the patch hash. If a future upstream bump regenerates the sourcemap, regenerate the patch with the sourcemap dropped to keep `patchedDependencies` hash deterministic. |

---

## Patch lifecycle

1. **Author** — `pnpm patch <pkg>@<version>` opens scratch dir; edit; `pnpm patch-commit <dir>`
2. **Verify** — patch file lands in `patches/`; `patchedDependencies` entry in `pnpm-workspace.yaml` updated
3. **Document** — add row to "Active patches" table above with: target, story, bug surface, fix summary, GP tracking reference, expiry condition, last-verified date
4. **Test** — author regression test under `__tests__/patches/<pkg>.integration.spec.ts` covering the patched semantics + edge cases
5. **CI guard** — `pnpm install --frozen-lockfile` validates patch hash; bump CI pnpm to ≥10 for `patchedDependencies` support
6. **Maintenance** — on upstream bump, re-verify patch applicability; if the new baseline fixes the bug, remove patch + entry and record the local removal evidence
7. **Audit cadence** — review all entries in this README at sprint close-out; flag any "last verified" > 30 days old

---

## Integrity guard (`framework-patch-guard`, v1.17.0 Story 2.4)

`python3 _grow/tools/validate_platform_boot_guards.py --root .` (gate `platform-boot-guards`, profiles `full` + `pre-push`):

- lockfile `patchedDependencies` keys == the `### <file>.patch` sections of this README == `patches/*.patch` files (transitive patches included)
- each section records the lockfile `patchedDependencies.<key>.hash` as **Lockfile hash** when the patch is verified; mismatch = FAIL
- version pin is read from the lockfile (patch key vs **Target** vs every resolved version); drift without re-verification = FAIL; `PATCH_REVIEWED=true` is a reported event, never a downgrade to WARN
- Patch keys in `package.json` `pnpm.patchedDependencies` and `pnpm-workspace.yaml` must be disjoint (explicit Story 3.3 r8 instruction); their union and paths must match the lockfile; `packageManager` pins pnpm
- **Last verified** age (<= 22 days PASS, 23..30 WARN, > 30 FAIL) only with `--profile full` (gate `platform-boot-guards-patch-age`) and at close-out — never in `pre-push`

## Runtime markers of installed patches (Story 2.4, checkpoint round 2)

The consumer-hash check (`packages/api/src/lib/__tests__/framework-patch-guard.test.ts`, table `PATCH_MARKERS`) declares explicit runtime markers per patch and target file. A marker is matched against the installed file after comments are stripped and whitespace is normalized, must appear in the new side of the patch hunks and must NOT appear in the old side. A comment carrying the marker text is not a match.

| Patch | Target file | Markers | Runtime check |
|---|---|---|---|
| `@medusajs/core-flows@2.14.2` | `dist/payment/steps/authorize-payment-session.js` | `const paymentModule = container.resolve(utils_1.Modules.PAYMENT); try { await paymentModule.cancelPayment(payment.id); }`, `logger.error(`...`); throw e; }` | none (markers only) |
| `@medusajs/framework@2.14.2` | `dist/http/router.js` | `ApiLoader.__gpStoreKeyContextPatch = "gp-store-key-context@1";`, `const gpWrappedPublishableKeyMiddleware = gpStoreKeyContextHook(...)` | `require(router.js).ApiLoader.__gpStoreKeyContextPatch === "gp-store-key-context@1"` |
| `@mercurjs/core@2.1.1` | `.medusa/server/src/api/store/products/middlewares.js` | `const query = req.scope.resolve(utils_1.ContainerRegistrationKeys.QUERY);`, `filterableFields.id = { $in: Array.from(visibleProductIds) };` | none (markers only) |
| `@mercurjs/core@2.1.1` | `.medusa/server/src/api/store/sellers/[id]/route.js` | `...req.filterableFields, }, }, { locale: req.locale, });` | none |
| `@mercurjs/core@2.1.1` | `.medusa/server/src/api/store/sellers/route.js` | `pagination: req.queryConfig.pagination, }, { locale: req.locale, });` | none |
| `@mercurjs/core@2.1.1` | `.medusa/server/src/modules/seller/models/seller.js` | `name: utils_1.model.text().searchable().translatable(),`, `description: utils_1.model.text().translatable().nullable(),` | none |

A new patch or a new target file without a row in `PATCH_MARKERS` fails the check (`MARKER_UNDECLARED`).

## ADR-276 — Story 3.3 r8, częściowy boot

### `@medusajs__medusa@2.14.2.patch`

| Field | Value |
|---|---|
| **Target** | `@medusajs/medusa@2.14.2` |
| **Lockfile hash** | `11e93d7a5ca72fa04e97a18f809e0fbfebb5882736cc36f95afc29d8f4c96750` |
| **Last verified** | 2026-11-30 — zastosowanie do tymczasowej kopii node_modules i testy F2–F5 z mutantami; instalacja NEEDS-LIVE-RUN |
| **Story** | v1.17.0 3.3, ADR-276 pkt 4–5 |
| **Fix** | Awaitowane fazy bootu i synchronizacja instancji; lifecycle pomija drugą synchronizację po F3, a w maintenance zwraca natywną obietnicę. Skrót pliku wynikowego sprawdza register-core-boot-phases.ts. |
| **Regression test** | core-boot-patches.unit.spec.ts; core-boot-phases.unit.spec.ts |
| **Expiry condition** | Przy zmianie 2.14.2 ponowić S-1b i mutanty; usunięcie wymaga nowego ADR. |

### `@medusajs__rbac@2.14.2.patch`

| Field | Value |
|---|---|
| **Target** | `@medusajs/rbac@2.14.2` |
| **Lockfile hash** | `49ba365299dd684d6ac8661d3ac5432c06f65a28c0879050f7a3791d90e75093` |
| **Last verified** | 2026-11-30 — zastosowanie do tymczasowej kopii node_modules i testy F2–F5 z mutantami; instalacja NEEDS-LIVE-RUN |
| **Story** | v1.17.0 3.3, ADR-276 pkt 4–5 |
| **Fix** | Awaitowane fazy bootu i synchronizacja instancji; lifecycle pomija drugą synchronizację po F3, a w maintenance zwraca natywną obietnicę. Skrót pliku wynikowego sprawdza register-core-boot-phases.ts. |
| **Regression test** | core-boot-patches.unit.spec.ts; core-boot-phases.unit.spec.ts |
| **Expiry condition** | Przy zmianie 2.14.2 ponowić S-1b i mutanty; usunięcie wymaga nowego ADR. |

### `@medusajs__translation@2.14.2.patch`

| Field | Value |
|---|---|
| **Target** | `@medusajs/translation@2.14.2` |
| **Lockfile hash** | `159a75503aeca1c5adb054df8e3fec9de19b989c16f6e48e0e56130290c6b6fc` |
| **Last verified** | 2026-11-30 — zastosowanie do tymczasowej kopii node_modules i testy F2–F5 z mutantami; instalacja NEEDS-LIVE-RUN |
| **Story** | v1.17.0 3.3, ADR-276 pkt 4–5 |
| **Fix** | Awaitowane fazy bootu i synchronizacja instancji; lifecycle pomija drugą synchronizację po F3, a w maintenance zwraca natywną obietnicę. Skrót pliku wynikowego sprawdza register-core-boot-phases.ts. |
| **Regression test** | core-boot-patches.unit.spec.ts; core-boot-phases.unit.spec.ts |
| **Expiry condition** | Przy zmianie 2.14.2 ponowić S-1b i mutanty; usunięcie wymaga nowego ADR. |

### `@medusajs__test-utils@2.14.2.patch`

| Field | Value |
|---|---|
| **Target** | `@medusajs/test-utils@2.14.2` |
| **Lockfile hash** | `484adf6e50291ae13e3a72f101d6e80e21392f416af6a763b8381be7ec2f2ea2` |
| **Last verified** | 2026-12-01 — prywatna kopia zależności, KU-79.25 dwa przypadki PASS na własnych klonach; TRUNCATE audytu odmawia, bez rynku odmowa; instalacja w gp-test NEEDS-LIVE-RUN |
| **Story** | v1.17.0 3.3-r9, ADR-276 R2(f), KU-79.25 |
| **Fix** | Migracje/syncLinks na kopii konfiguracji owner bez auth/workflows.options.database; osobna pula DDL/teardown; od drugiego przypadku owner fixture z zamknięciem i clearInstances, następnie świeża pula wykonania, awaitowane F3/F4 i ready przed ciałem testu. |
| **Regression test** | core-test-runner.unit.spec.ts; core-boot-patches.unit.spec.ts; framework-patch-guard.test.ts |
| **Expiry condition** | Przy zmianie 2.14.2 ponowić S-1b i dwa przypadki runnera z mutantami; usunięcie wymaga nowego ADR. |

R15: teardown pomija jawnie `operator_multi_vendor_flag_audit`, `voucher_pii_consent_audit`, `operator_t30_kickoff`, `phase_b_smoke_gate_ratifications` i `voucher_delivery_decision`; ich triggery pozostają aktywne, dane znikają dopiero przy DROP własnego klonu. Przed resetem zachowuje referencje pul modułów, zamyka je po lifecycle i usuwa cache singletonów korzenia Awilix po fixture. Definicje linków z importów Node są zachowane przy resetowaniu instancji DB. Evidence: super-repo `evidence/3-3/r15/` oraz `integration-tests/evidence/story-3-3-r15/`.

Provisioning starej sześciokolumnowej tabeli seller w szablonie: po załadowaniu zatwierdzonego `infra/gp-test/.env.test` wykonać `node integration-tests/manual/story-3-3-r15-refresh-pg-profile.cjs` (transakcja ROLLBACK), następnie `node integration-tests/manual/story-3-3-r15-refresh-pg-profile.cjs --apply`. CLI wybiera wyłącznie `gp_mercur_pg_test` z markerem gp-test/pg_profile i właścicielem; test funkcji używa własnego profilu `gp_story_seller_<id>_pg_test`. Skrypt blokuje tabelę, sprawdza typy/NULL-e/defaulty, PK, CHECK i definicje indeksów; zachowuje dane i bierze DDL oraz backfill z zainstalowanych migracji Mercur. Przyjmuje dokładnie stary stub albo pełny model, ponowienie jest idempotentne, obcy kształt odmawia. Nie uruchamia stacka ani migracji na live. Test środowiskowy: `node integration-tests/manual/story-3-3-r15-profile-proof.cjs`; kontrola mutanta bezwarunkowego COMMIT musi odmawiać z `GP_R15_MUTANT_COMMIT=1`.

Cztery łatki ADR-276 są zadeklarowane. S-1 sprawdza znacznik i skrót test-utils wyłącznie w runnerze. Przed configLoaderOverride helper tworzy dwie własne, nieistniejące bazy Mercur/core z jawnych szablonów `*_pg_test` (właściciel + dodatni marker `pg_profile`, zgodny z `GP_CORE_DATABASE_URL`). Granty dziedziczy z przygotowanego szablonu; hasła bierze ze zmiennych `GP_WORKFLOW_ENGINE_DATABASE_PASSWORD` i `GP_AUTH_IDENTITY_DATABASE_PASSWORD`, nie zmienia globalnych haseł ról. Dedykowane URL-e otrzymują cel własnego klonu przed ładowaniem konfiguracji i pełnym audytem ról. Cleanup zamyka własną aplikację i pule, następnie kasuje zwykłym DROP wyłącznie oba klony z dowodem utworzenia w tej sesji (bez pg-god.shutdown) i odtwarza środowisko operatora. Zajęty template lub istniejący cel = odmowa, bez kończenia sesji PostgreSQL.

Reprodukcja dwóch przypadków pełnej GP: po instalacji łatek, migracjach i provisioningu obu profili `gp_mercur_pg_test`/`gp_core_pg_test`, w głównym checkoucie backendu, ze źródłowym `.env.test` i `unset GP_INSTANCE_ID`: `node integration-tests/manual/story-3-3-r9-runner.cjs --run`. Helper wiąże czasową tożsamość procesu z dodatnim markerem odczytanym z obu profili i przywraca brak `GP_INSTANCE_ID` po sesji. Uruchomienie pozostaje NEEDS-LIVE-RUN; jednostkowe testy mierzą kod łatki w katalogu tymczasowym i kontrolowane pule. Fixture sagi 8.3 bez kontekstu GP wymaga niezależnego pomiaru z obowiązkowym hookiem; nie dodano obejścia.
