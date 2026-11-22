/**
 * jest `globalSetup` — v1.17.0 Story 1.1 (AC2, AD-76, E-15).
 *
 * Profil PG (`TEST_TYPE` z sufiksem `-pg` albo `stripe-multi-order`) zakłada
 * i kasuje dane. Zanim wystartuje jakakolwiek suita (a więc przed jakimkolwiek
 * DDL), strażnik:
 *   1. sprawdza WARTOŚĆ wszystkich trzech URL-i bazy (`*_test`);
 *   2. łączy się z `DATABASE_URL` i czyta znacznik `gp_meta.stack_marker`;
 *      profil PG startuje wyłącznie na bazie `pg_profile`. Baza żywego stacka
 *      (`live`) i baza bez znacznika = odmowa startu (rc != 0).
 *
 * Bazę `pg_profile` zakłada jedna komenda:
 *   npx gp-ops env bootstrap --env test --stack-role pg_profile --apply --yes
 */
const {
  assertAllDatabaseUrlsAreTest,
  evaluateStackMarker,
  readStackMarker,
  redactDatabaseUrl,
} = require("./test-db-guard");

function isPgProfile(testType) {
  return /-pg$/.test(testType) || testType === "stripe-multi-order";
}

module.exports = async function globalSetup() {
  const testType = process.env.TEST_TYPE ?? "";
  if (!isPgProfile(testType)) return;

  // jest ładuje `.env.test` w jest.config.js; tu liczy się środowisko wykonania.
  assertAllDatabaseUrlsAreTest(process.env, `TEST_TYPE=${testType}`);

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Client } = require("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  let marker;
  try {
    marker = await readStackMarker(client);
  } finally {
    await client.end();
  }
  const verdict = evaluateStackMarker("pg_profile", marker);
  if (!verdict.allowed) {
    throw new Error(
      `[test-db-guard] Odmowa startu profilu PG (TEST_TYPE=${testType}) na ` +
        `${redactDatabaseUrl(process.env.DATABASE_URL)} [${verdict.code}]: ${verdict.detail}`,
    );
  }
};
