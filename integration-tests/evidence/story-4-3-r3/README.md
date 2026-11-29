# Story 4.3 — runda fix 3

Zakres: dokładnie R-1, R-2, R-3 z klucza `4.3-r3` wejściowego rejestru
findingów. Baza super: `f8cf0756ded6f682c80a45f85ede90687d2ef656`;
baza backend: `f8d5c8dfdc003c8b040cd62eb6dd1d4456036ee8`.
Na wejściu oba drzewa były czyste; backend na gałęzi story.

- R-1: niezależna sesja `carrier_evidence` zmierzyła dwa istniejące człony CLI,
  11 pojedynczych mutantów produktu (rc=1), kontrole dodatnie przed/po (rc=0).
  Trzy nośniki AD-59[1], AD-59[2], AD-68[6] przeszły na existing.
  `carrier-proof-bundle.json` zawiera kopię manifestów i wyników architektury,
  aby dowód był także w commicie backendu. Oryginały mapy i evidence
  `evidence/4-3/r3/carriers/` w super pozostają do commita sesji głównej.
  Architecture PASS na drzewie i dla 4.3=review w kopii /tmp; status oryginału
  ma identyczny digest przed/po. Człon state-event-producer-scope jest statyczny,
  nie łączy się z PG. Oddzielny profil PG opisano niżej.
- R-2: fabryka refund-entitlement pozostaje nazwanym adapterem do konsolidacji
  4.4; brak produkcyjnego wywołującego potwierdzono przez inwentarz call-site.
  Refund Stripe przechodzi przez istniejący workflow i revokeEntitlementsOnRefund.
  Dwa nowe testy PG używają rzeczywistej fabryki stripe-payment-audit,
  PG_CONNECTION i zainstalowanego hooka, bez ręcznego ALS/GUC. Sprawdzają
  commit stanu, kodu, dedupu i koperty (identyczne xmin), replay bez nowych
  zapisów/emisji, rollback przy odmowie INSERT outboxu i ponowienie tego samego
  event_id po usunięciu przeszkody. `pg-mutant-measurement.json`: pominięcie
  appendContractEvents dla refundu czerwieni oba testy; pomiar niezależnej sesji
  `cli_exit`, źródło przywrócone bajtowo. `pg-first.json` zachowuje pierwszą
  zieloną iterację; `pg-final.json` końcowe, mocniejsze asercje po review.
- R-3: `cli-exit/probe.cjs` uruchamia rzeczywisty CLI start i kopię rzeczywistego
  instrumentation/guard w izolowanym projekcie. Odmowa to status procesu 1,
  zgodna konfiguracja to 0. Mutant exit(0) czerwieni obie kontrole odmowy.
  Brak dowodu defektu produktu: komunikatu wrappera z żywego pomiaru nie można
  przypisać kodowi CLI. Osobny README opisuje analizę i powtórzenie.

Polecenia jednostkowe z GP/backend, bez wzorca:

```bash
set -a
. /home/robsz/prj/GP/infra/gp-test/.env.test
set +a
export DATABASE_URL=$GP_MERCUR_DATABASE_URL GP_INSTANCE_ID=gp-test
pnpm run test:unit --json --outputFile=integration-tests/evidence/story-4-3-r3/unit-before.json
pnpm run test:unit --json --outputFile=integration-tests/evidence/story-4-3-r3/unit-after.json
pnpm exec tsc --noEmit -p tsconfig.json
```

Pełne zbiory nazw i liczniki: `red-name-sets.json`; pliki unit-*.json/log
zachowują surowy wynik Jest. Pełna nazwa obejmuje wszystkie describe i nazwę
asercji; suity bez nazwanych asercji są liczone osobno. Wąski pomiar PG mutanta
służy dowodowi testu, nie pomiarowi regresji pełnego profilu jednostkowego.

Profil PG: wyłącznie gp_mercur_pg_test/gp_core_pg_test oznaczone pg_profile;
własne schematy, bez zmiany znacznika żywej bazy, początkowo unset GP_INSTANCE_ID.
Suita deklaruje tożsamość dopiero w swoim beforeAll i przywraca ją w afterAll.

```bash
export DATABASE_URL=${GP_MERCUR_DATABASE_URL%/*}/gp_mercur_pg_test
export GP_MERCUR_DATABASE_URL=$DATABASE_URL
export GP_CORE_DATABASE_URL=${GP_CORE_DATABASE_URL%/*}/gp_core_pg_test
unset GP_INSTANCE_ID
python3 integration-tests/evidence/story-4-3-r3/measure-refund-mutant.py
pnpm run test:integration:transactional-outbox-pg --json --outputFile=integration-tests/evidence/story-4-3-r3/pg-final.json
```

Walidatory mają logi architecture/deferred/transactional-outbox/event-contracts.
Testy Python dwóch istniejących walidatorów: 155 PASS, dwa zastane czerwone
pg-pool-key-ban, te same nazwy co w rundzie 2; `python-tests.log` zawiera wynik.
Nie dodano walidatora _grow, więc rejestr bramek nie wymaga nowego wpisu.
`eol.json` potwierdza CRLF refund-entitlement oraz zgodność obu diff --stat.
`review-triage.json` dokumentuje trzy niezależne warstwy review i poprawki dowodu.

**NEEDS-LIVE-RUN:** refund przez Stripe test mode wykona sesja główna według
[dokładnego runbooka](live-refund-runbook.md). W tej rundzie sprawdzono składnię
skryptu i poleceń, bez wykonania na żywym stacku. Zastany żywy PASS
expire/redeem/relay z `live-2026-11-29-*` nie jest dowodem żywego refundu.
DW-15-710 pozostaje nośnikiem pozostałego przebiegu. DW-15-711/749 pozostają
otwarte dla szerszego niezależnego pomiaru TS/PG; flip członów CLI ich nie zamyka.
Nie utworzono nowego DW (maksimum obu odczytanych rejestrów 750).

Nie uruchamiano install, push, PR, merge ani stash. Nie uruchamiano/restartowano
serwera 9002 ani nie zabijano obcych procesów. Sprint-status i stare wydania
pozostały nietknięte. Commit obejmuje wyłącznie backend; super commit sesji głównej.
