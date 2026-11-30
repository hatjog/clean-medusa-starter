# s1-bramki-merge — dowody integracji 2026-11-30

Merge rodziców 5b5ccf40a9b729bc41ee7893fb238f0105c64934 i
52ed76864c7a2577762d9eabacce8c2a9b8bcbdb. Dwa konflikty rozwiązano zachowując
H5-A, stały zapis odmowy i ścisły refundowy DLQ; migracja ADR-278 ma nowy
numer 1779030000000 po obu migracjach 5.1.

`migration-before.log` i `migration-test-red.log` dowodzą początkowej kolizji.
`integration-o5-red.log` oraz `python-integration-red.log` zawierają etap
integracji przed poprawkami O5 i fixture. `refund-policy-missing-red.log`
dowodzi mutanta braku końcowej polityki operatora. Końcowe wyniki mają
sufiks `after`; `python-after.log` to pełny wymagany zestaw Python,
`o5-python-after.log` to ponowny pomiar dwóch modułów po uwagach review.

`unit-before.json` wykonano po ręcznym rozwiązaniu konfliktów, przed naprawą
numeracji. `unit-after.json` rozszerza zestaw o numeric-minor i subscriber
oraz test factory → hooked Knex. To pomiar celowany, nie porównanie pełnego
pakietu. `factory-knex-mutant-red.log`: pominięcie zapisu odmowy daje rc=1;
źródło zostało przywrócone bajtowo przed końcowym pomiarem.

O5, migration-registry, money-path-pg-profile (domyślny i state-event-producer-scope),
money-path-symbol-inventory, money-path-brake-carrier, architecture-ad-carriers,
deferred-work-registry: PASS. Pełny platform-boot-guards ma rc=3 wyłącznie
z zastanego core-surface-dispositions NEEDS-LIVE-RUN (DW-15-1109).

Nowy test pełnej sekwencji migracji i obu polityk operatora jest przygotowany
w refund-ingress-recovery-pg.integration.test.ts; pomiar izolowanego PG oraz
zastosowanie migracji gp-test wykonuje sesja główna. Nie uruchamiano pełnego
test:unit/pre-push, pnpm install ani procesu9002. F3/F4/ADR-279 bez zmian zachowania.

Patch super-repo jest kopią zmian walidatorów/rejestru, które publikuje sesja
główna. `summary.json` opisuje zakres pomiaru, rodziców i zakończenia linii;
`sha256.json` przypina dowody bez samoodwołania. Historyczne logi R2/R3
pozostają niezmienionym zapisem pomiarów z dawnym numerem migracji.
