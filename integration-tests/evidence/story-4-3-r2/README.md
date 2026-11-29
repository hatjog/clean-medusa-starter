# Story 4.3 — runda fix 2, M-1 (integracja)

Zakres: semantyczne rozwiązanie scalenia rozpoczętego przez sesję główną.
Gałąź backendu: `story/v1.17.0-4-3-emisja-zdarzen-stanu-kompletna`.
Pełne identyfikatory obu rodziców i super-repo: `baseline-candidate.json`.

Pomiar „przed” dotyczy kompilującego się kandydata scalenia, po usunięciu
znaczników konfliktów i po połączeniu testów obu kontraktów, przed naprawą
kontroli instancji producenta. Kandydat zachowuje warunkowe sprawdzenie
`GP_INSTANCE_ID` z 3.4 (tylko captured z order_id) i outbox 4.3.
Kopie obu konfliktowych plików tego kandydata: `candidate-*.txt`.
`unit-before.json` i `unit-after.json` to wyniki **pełnego** profilu bez wzorca;
`red-name-sets.json` porównuje pełne nazwy czerwonych testów, także nazwy suit.
Wąskie profile `target-*.json` służą wyłącznie iteracji i dowodowi red/green.

Polecenia z `GP/backend` (środowisko nie jest kopiowane do evidence):

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL=$GP_MERCUR_DATABASE_URL GP_INSTANCE_ID=gp-test
pnpm run test:unit --json --outputFile=integration-tests/evidence/story-4-3-r2/unit-after.json
pnpm exec tsc --noEmit -p tsconfig.json
```

PG: wyłącznie izolowana baza oznaczona `pg_profile`, własne schematy suit.
Znacznik bazy żywego stacka pozostaje bez zmian. Oba pliki (transactional-outbox
4.2 i producenci story 4.3) wybiera ten sam profil:

```bash
export DATABASE_URL=${GP_MERCUR_DATABASE_URL%/*}/gp_mercur_pg_test
pnpm run test:integration:transactional-outbox-pg --json --outputFile=integration-tests/evidence/story-4-3-r2/pg.json
```

Weryfikowane kontrakty: named refusal AD-53 przed acquire; zgodność instancji
producenta z RLS; realny subscriber bez ręcznego ALS (także natywne `{id}`);
zapis payment i entitlement do outboxu przed commit; brak bezpośredniej emisji
przez producenta. Publikacja pozostaje zadaniem przekaźnika 4.2.

**NEEDS-LIVE-RUN:** smoke gp-test z `DW-15-710` wykonuje sesja główna po integracji.
Dokładne polecenia migracji, buildu, uruchomienia i uprzęży:
[runbook rundy 1](../story-4-3-r1/live-runbook.md).
Ta runda nie uruchamia ani nie zatrzymuje procesu na porcie 9002.
