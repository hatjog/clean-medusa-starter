# R-3: rzeczywisty kod wyjścia `medusa start`

Pomiar 2026-11-29: **PASS**. Bezpośredni strażnik i rzeczywiste
`node node_modules/@medusajs/cli/cli.js start --port 0` kończą proces kodem **1**
przy `BOOT_INSTANCE_IDENTITY_MISMATCH`. Wynik pochodzi z `spawnSync.status`,
bez potoku powłoki, procesu w tle ani interpretacji komunikatu terminala.
`result.json` zawiera stdout/stderr i SHA-256 badanego strażnika.

Powtórzenie z katalogu `GP/backend`:

```bash
node integration-tests/evidence/story-4-3-r3/cli-exit/probe.cjs
node integration-tests/evidence/story-4-3-r3/cli-exit/probe.cjs --mutant-exit-zero
```

Pierwsze polecenie: rc=0, obie asercje statusu procesu dziecka PASS.
Drugie: rc=1, obie asercje FAIL, `result-mutant.json` pokazuje statusy dzieci 0.
Mutant podmienia wyłącznie `exit(1)` na `exit(0)` w kopii strażnika kompilowanej
do własnego katalogu tymczasowego; nie edytuje produktu.

Próba używa rzeczywistego CLI, kopii produkcyjnego `instrumentation.ts` i źródła
strażnika skompilowanych TypeScriptem z zainstalowanego backendu. Dodatnia kontrola
`instrumentation-positive` ma zgodną konfigurację, brak URL bazy i kończy się
kodem 0 bez odmowy; mutant jej nie zmienia. Własny minimalny projekt ma konfigurację
`instance.yaml` z inną tożsamością niż `GP_INSTANCE_ID`; ta odmowa dochodzi do
tego samego końcowego `exit(1)` co odmowa znacznika bazy. Nie łączy się z bazą,
nie czyta `.env` ani sekretów, nie tworzy listenera i nie dotyka procesu 9002.
Każdy własny proces ma timeout 45 s, katalog tymczasowy jest sprzątany.

Analiza zainstalowanych źródeł:

- `@medusajs/cli/dist/create-cli.js`: handler `start` wywołuje lokalne `cmd(args)`
  i pozostawia obietnicę otwartą; nie nadpisuje `process.exit(1)`.
- `@medusajs/medusa/dist/commands/start.js`: zwykły `start` wywołuje
  `registerInstrumentation(directory)` w tym samym procesie, przed stworzeniem
  serwera. Fork pojawia się dopiero przy jawnej opcji `--cluster`.
- `develop` celowo zachowuje nadrzędny watcher po śmierci dziecka. Żywy pomiar
  story używał `start` bez `--cluster`, więc ten kontrakt nie ma tu zastosowania.

Żywy `live-2026-11-29-boot-instance-mismatch.log` potwierdza odmowę startu,
lecz nie zawiera surowego wyniku `wait`/kodu procesu. Obserwacja
`[exited with code 0]` istnieje tylko w podsumowaniu tego pomiaru i nie daje
się przypisać samemu CLI na podstawie zachowanego logu. Nadzorca uruchamiający
bezpośrednio `medusa start` otrzymuje poprawne rc=1. Produkt nie wymaga zmiany;
próba regresyjna chroni tę własność i została sprawdzona mutantem.
