# Kolektor S-1b, story 3.3 r9

Skrypt `story-3-3-r9-s1b.cjs` uruchamia jeden wlasny proces Medusy.
Przed uruchomieniem sprawdza URL-e baz przez `test-db-guard` (wylacznie
`*_test`). Nie wykonuje instalacji, migracji, provisioning ani restartu
istniejacej uslugi. Port 9002 jest odrzucany.

Kompletna kolejnosc po integracji jest w story 3.3, sekcja rundy 9
NEEDS-LIVE-RUN. Tam nalezy wykonac najpierw instalacje latek, build, migracje
i provisioning. Ponizsza tabela opisuje wywolania samego kolektora.

| Tryb | CWD | Argumenty po `node <backend>/integration-tests/manual/story-3-3-r9-s1b.cjs` |
|---|---|---|
| start, shared | `<backend>/.medusa/server` | `--mode start --worker-mode shared --port 19033 --out <evidence>/s1b-start.json` |
| develop | `<backend>` | `--mode develop --worker-mode shared --port 19034 --out <evidence>/s1b-develop.json` |
| start, server | `<backend>/.medusa/server` | `--mode start --worker-mode server --port 19033 --out <evidence>/s1b-server.json` |
| worker | `<backend>/.medusa/server` | `--mode worker --worker-mode worker --port 19035 --out <evidence>/s1b-worker.json` |
| exec | `<backend>` | `--mode exec --worker-mode server --out <evidence>/s1b-exec.json` |

Przy kazdym wywolaniu wymagany jest swiezy
`GP_RLS_HOOK_RUNTIME_REGISTRY_RUN_ID`; para server/worker moze wspoldzielic ten
identyfikator i wymaga roznych plikow wyjsciowych. Launcher dodatkowo generuje
unikalny `launch_id`, wiec stary dokument z tym samym run-id nie zostaje dowodem
nowego uruchomienia. `--duration-ms 240000` daje czas na pierwsze zadanie HTTP;
domyslny limit to 60000 ms, maksymalny 600000 ms. Po limicie wysyla SIGTERM
wylacznie do grupy procesu utworzonej przez ten launcher (obejmuje dzieci develop),
czeka 5 sekund na zakonczenie i flush, a nastepnie SIGKILL do pozostajacych
procesow tej samej wlasnej grupy. SIGINT/SIGTERM launchera uruchamia to samo
sprzatanie. Zakonczenie supervisora takze odczekuje ograniczony grace na dzieci.

Dla `--out /abs/evidence/s1b-server.json` kolektor zapisuje podczas pracy:

- `/abs/evidence/s1b-server.<pid>.json`: slad `gp.s1b.capture/1`, pole
  `capture_run_id`, `launch_id`, `pid`, `armed`, `phases`, `queries`,
  `acquires`, `events`, `runtime_registry_path`;
- `/abs/evidence/s1b-server-runtime.<pid>.json`: rejestr runtime producenta F5;
- po zakonczeniu: plik bazowy `s1b-server.json`, manifest `gp.s1b.launch/1`
  wskazujacy pliki konkretnych procesow. To manifest, nie rejestr runtime.

Mozna czekac na slad z `armed: true` i wpisem
`phases: {phase: "f5", result: "complete"}`, a nastepnie odczytac PID
i sciezke runtime bez czekania na koniec launchera. Dla develop oddzielne PID-y
zapobiegaja nadpisywaniu sladu supervisora przez proces aplikacji.
Kazde zapytanie Knex ma faze, stos, nazwy relacji oraz wynik
succeeded/refused/error z symbolicznym kodem. Acquire ma te same wyniki.
Niesekretne pool.id rozrozniaja klientow; source identyfikuje wspolna
PG_CONNECTION i pule z application_name gp-auth-identity/gp-workflow-engine,
a pozostale pule sa jawnie unclassified_pool. SQL i bindings nie sa zapisywane.
Acquire rzeczywistego klienta wspolnej puli jest przechwycony po F4 takze
wtedy, gdy hook odmawia przed powrotem z acquire. Zapytania podczas przejscia
F4 sa osobna pozycja do oceny, bez twierdzenia, ze caly callback jest nieuzbrojony. Symboliczne emisje i dostarczenia zdarzen nie zawieraja payloadow.

Kod wyjscia 3 oznacza PARTIAL: kompletna sekwencja F2-F5, poprawne zakonczenie
procesu albo wlasny SIGTERM kolektora, lecz nadal potrzebna jest ocena S-1b.
Kod 1 oznacza brak uzbrojenia/pelnej sekwencji lub awarie procesu. Kolektor
nigdy nie wystawia PASS. Brak tabel z mozliwoscia ustalenia celu, brak query,
brak dostarczenia pierwszego defaults na pustej bazie i nieocenione dyspozycje
acquire po F4 sa jawne w `not_measured`; porownanie z zamknieta lista tabel
nie zastepuje decyzji ADR dla wykrytych relacji. W przypadku runnera nalezy
zebrac co najmniej dwa przypadki w jednej sesji przez ten sam preload
(`GP_S1B_CHILD=1`, `GP_S1B_MODE=medusaIntegrationTestRunner`,
`GP_S1B_CAPTURE_OUT=<absolute-json>`, `NODE_OPTIONS=--require=<absolute-script>`).

Testy jednostkowe nie uruchamiaja Medusy ani PostgreSQL. Weryfikuja fazy,
mutant bez F4, propagacje odmowy bez tresci bledu w evidence, pozna rejestracje,
ekstrakcje relacji bez danych, odmowe bazy nietestowej/portu 9002 i odrzucenie
starego pomiaru, nieprawidlowego exit oraz niekompletnej kolejnosci.

Test subprocessu NODE_OPTIONS laduje prawdziwy Knex i modul loadera Medusy,
ale podstawia transport w pamieci i nie startuje aplikacji ani PG.
Mutanty odlaczajace automatyczny intercept Knex/loadera sa czerwone.
Testy shutdown uzywaja atrapy child oraz zegara, bez sygnalizowania procesow.
