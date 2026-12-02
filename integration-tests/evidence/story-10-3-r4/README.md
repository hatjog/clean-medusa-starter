# Story 10.3, runda r4 — dowody w commicie backendu

Kopia pomiarów z super-repo `evidence/10-3/*r4*`, z zachowaniem nazw plików.
`baseline-after-r4.json` wiąże pomiary z bazą git oraz SHA-256 źródeł.
`mutants-r4.json`: 10/10 KILLED; log każdego mutanta obok.
`impact-tests-r4.txt`: źródłowa lista --findRelatedTests i opis środowiska.
`impact-results-r4.json`: 391 PASS / 1 FAIL; ta sama nazwa H6 jest czerwona
na bazie (`baseline-h6-r4.json`), więc new_red_names=[].
PG: 9 PASS, zero SKIP, migracja replay, RLS i izolacja salonów.
Bez GP_INSTANCE_ID: 39 unit + 9 PG PASS. Typecheck i 154 pytest PASS.

Dokumentacja i wykonywalne polecenia HTTP dla sesji głównej:
`_bmad-output/releases/v1.17.0/implementation-artifacts/evidence/10-3/live-runbook-r4.md`
w super-repo. HTTP/UI: NEEDS-LIVE-RUN. Nie restartowano :9002.

Domyślny walidator inwentarza wybiera historyczne v1.16.0 (czerwone);
aktualny `--release v1.17.0` po regeneracji jest zielony.
Próba migratora całej bazy gp_mercur_pg_test trafiła na zastaną atrapę
public.seller bez deleted_at; profil PG tworzy seller z rzeczywistej migracji
core we własnym schemacie, wykonuje migrację GP i sprząta schemat.

Logi tekstowe znormalizowano: bez kodów ANSI i białych znaków na końcach linii.
