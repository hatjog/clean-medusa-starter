# KU-63.2 — mutant wypływu

Niezależny wykonawca money_pg uruchomił kopię modułu w pamięci przez TypeScript transpile.
Nie zmieniał warunku ani produkcyjnego pliku na dysku: podmienił wyłącznie
`amount_minor: lineAmountMinor` na `amount_minor: payload.amount_minor`.
Kontrola workflow.emit wysłała [420,150]; mutant wysłał [570,570] i oblał tę samą asercję.
Wynik: [ku-63-2-mutant.json](ku-63-2-mutant.json), powtarzalny nośnik: [ku-63-2-mutant.cjs](ku-63-2-mutant.cjs).

To kontrola jednostkowa wypływu, nie pomiar PostgreSQL. PG jest NEEDS-LIVE-RUN;
dokładne polecenia w [runbook-live.md](runbook-live.md). Profil PG mierzy rzeczywisty proces workflow
N=2 z NUMERIC string oraz kwoty zapisane w kodzie i snapshocie. Nie mierzy ręcznie zbudowanej koperty.
