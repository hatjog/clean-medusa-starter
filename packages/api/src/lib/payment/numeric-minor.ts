/**
 * v1.16.0 Story 3.5 (FR-13, ADR-166, NFR-2, DW-15-134) — kwoty minor z kolumn
 * NUMERIC bez pośredniego `float`.
 *
 * node-pg zwraca NUMERIC jako STRING (np. `"25000.00"`). Wcześniejsza
 * konwersja `Number(r.amount)` przepuszczała wartość przez double — dla
 * wartości powyżej `Number.MAX_SAFE_INTEGER` (`"9007199254740993"`) dawała
 * CICHO inną liczbę. Tutaj wartość zostaje łańcuchem aż do granicy, na której
 * kontrakt wymaga liczby (koperta `envelope.v1`, snapshot polityki), a
 * zamiana na liczbę jest dokładna (BigInt) albo jest odmową (`null`).
 *
 * Jednostka: GP przechowuje kwoty w jednostkach MINOR (grosze) —
 * `modules/payment-stripe-multi-market/amount-normalization.ts`,
 * `specs/domains/commerce/README.md`. Żadnego mnożnika tu nie ma.
 */

import BigNumberJS from "bignumber.js"

const NUMERIC_STRING = /^-?\d+(\.\d+)?$/

/**
 * Normalizuje wartość kolumny NUMERIC (string z node-pg albo liczba z mocka)
 * do łańcucha dziesiętnego. Nieczytelna wartość ⇒ `null` (fail-closed
 * u wołającego, C2-L-3), nigdy `0`.
 */
export function readNumericMinorString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim()
    return NUMERIC_STRING.test(trimmed) ? trimmed : null
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return null
    const text = String(value)
    return NUMERIC_STRING.test(text) ? text : null
  }
  return null
}

/**
 * Dokładna zamiana łańcucha NUMERIC na całkowitą kwotę minor.
 *
 * v1.17.0 Story 5.1 (ADR-263, AD-63, KU-63.5): część ułamkowa ≠ 0 jest
 * ODMOWĄ (`null`), nigdy obcięciem — jednostka minor nie niesie mniejszej
 * precyzji, więc ułamek grosza to anomalia danych. Wartość spoza bezpiecznego
 * zakresu liczb całkowitych ⇒ `null`. Wariant z kodem odmowy:
 * {@link fromPgNumeric}.
 */
export function numericMinorStringToSafeInteger(
  value: string | null | undefined
): MinorUnits | null {
  const outcome = parseMinorText(value)
  return outcome.ok ? outcome.value : null
}

/** Skrót: wartość z bazy (NUMERIC) → całkowita kwota minor albo `null`. */
export function readDatabaseMinorInteger(value: unknown): MinorUnits | null {
  return numericMinorStringToSafeInteger(readNumericMinorString(value))
}

/**
 * Wariant ŚCISŁY: część ułamkowa musi być zerowa (`"12345.00"` → 12345,
 * `"123.45"` → `null`). Od Story 5.1 tożsamy z {@link readDatabaseMinorInteger}
 * (obcinanie usunięte); zostaje jako nazwa dla wołających sprzed 5.1.
 */
export function readDatabaseMinorIntegerStrict(value: unknown): MinorUnits | null {
  return numericMinorStringToSafeInteger(readNumericMinorString(value))
}

// ─────────────────────────────────────────────────────────────────────────────
// v1.17.0 Story 5.1 (FR-12 T2, AD-63 Rule 3, ADR-263) — jeden typ kwotowy.
//
// `MinorUnits` to markowany `number` (NIE JS `bigint`): całkowita kwota w
// jednostkach minor waluty, z asercją `Number.isSafeInteger`. Konstruowany
// WYŁĄCZNIE w tym module (bramka `money-path-symbol-inventory`
// `minor-units-boundary-ast`); funkcje postingu, koperty i snapshotu
// przyjmują wyłącznie `MinorUnits`, więc surowy `number` daje błąd `tsc`.
// `bigint` wyłącznie dla nowych kolumn (§16 D-23); globalny
// `pg.types.setTypeParser` jest zakazany (bramka `set-type-parser-ban`).
// ─────────────────────────────────────────────────────────────────────────────

declare const MINOR_UNITS_BRAND: unique symbol

/** Całkowita kwota w jednostkach minor waluty (grosze dla PLN). */
export type MinorUnits = number & { readonly [MINOR_UNITS_BRAND]: "MinorUnits" }

export type MinorUnitsRefusalCode =
  | "MINOR_UNITS_NOT_NUMERIC"
  | "MINOR_UNITS_FRACTIONAL"
  | "MINOR_UNITS_UNSAFE_INTEGER"
  | "MINOR_UNITS_UNKNOWN_CURRENCY"

/** Odmowa konstrukcji `MinorUnits` — zawsze z kodem, nigdy cicha korekta. */
export class MinorUnitsRefusalError extends Error {
  readonly code: MinorUnitsRefusalCode
  readonly input: string

  constructor(code: MinorUnitsRefusalCode, input: unknown) {
    const shown = typeof input === "string" ? input : String(input)
    super(`${code}: kwota "${shown}" nie jest kwotą MinorUnits`)
    this.name = "MinorUnitsRefusalError"
    this.code = code
    this.input = shown
  }
}

/**
 * JEDYNA tabela wykładników walut (ISO 4217, liczba miejsc jednostki minor)
 * toru pieniądza GP. Waluta spoza tabeli ⇒ odmowa z kodem, nie domyślne 2.
 */
export const ISO_4217_MINOR_EXPONENT: Readonly<Record<string, 0 | 2 | 3>> =
  Object.freeze({
    PLN: 2, EUR: 2, USD: 2, GBP: 2, CHF: 2, CZK: 2, HUF: 2, RON: 2, BGN: 2,
    SEK: 2, NOK: 2, DKK: 2, UAH: 2, CAD: 2, AUD: 2,
    JPY: 0, KRW: 0, ISK: 0, CLP: 0, VND: 0,
    KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3, IQD: 3, LYD: 3,
  })

/** Wykładnik jednostki minor waluty z {@link ISO_4217_MINOR_EXPONENT}. */
export function currencyMinorExponent(currency: string): 0 | 2 | 3 {
  const exponent = ISO_4217_MINOR_EXPONENT[String(currency).trim().toUpperCase()]
  if (exponent === undefined) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_UNKNOWN_CURRENCY", currency)
  }
  return exponent
}

type ParseOutcome =
  | { ok: true; value: MinorUnits }
  | { ok: false; code: MinorUnitsRefusalCode }

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

function fromBigIntExact(big: bigint): ParseOutcome {
  if (big > MAX_SAFE || big < -MAX_SAFE) {
    return { ok: false, code: "MINOR_UNITS_UNSAFE_INTEGER" }
  }
  const n = Number(big)
  return { ok: true, value: (Object.is(n, -0) ? 0 : n) as MinorUnits }
}

function parseMinorText(value: string | null | undefined): ParseOutcome {
  if (typeof value !== "string" || !NUMERIC_STRING.test(value)) {
    return { ok: false, code: "MINOR_UNITS_NOT_NUMERIC" }
  }
  const [integerPart, fraction] = value.split(".")
  if (fraction !== undefined && /[^0]/.test(fraction)) {
    return { ok: false, code: "MINOR_UNITS_FRACTIONAL" }
  }
  return fromBigIntExact(BigInt(integerPart))
}

function unwrap(outcome: ParseOutcome, input: unknown): MinorUnits {
  if (outcome.ok) return outcome.value
  throw new MinorUnitsRefusalError(outcome.code, input)
}

/**
 * Kwota z liczby całkowitej w pamięci (np. `amount_minor` z JSON metadanych)
 * → `MinorUnits`. Ułamek ⇒ `MINOR_UNITS_FRACTIONAL`, poza bezpiecznym
 * zakresem ⇒ `MINOR_UNITS_UNSAFE_INTEGER`.
 */
export function minorUnits(value: number): MinorUnits {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", value)
  }
  if (!Number.isInteger(value)) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_FRACTIONAL", value)
  }
  if (!Number.isSafeInteger(value)) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_UNSAFE_INTEGER", value)
  }
  return (Object.is(value, -0) ? 0 : value) as MinorUnits
}

/**
 * Kolumna `bigint` (int8) z node-pg — domyślnie STRING (bez globalnego
 * `setTypeParser`). Dopuszcza też `bigint` i bezpieczny `number`.
 */
export function fromPgInt8(value: unknown): MinorUnits {
  if (typeof value === "bigint") return unwrap(fromBigIntExact(value), value)
  if (typeof value === "number") return minorUnits(value)
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return unwrap(fromBigIntExact(BigInt(value.trim())), value)
  }
  throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", value)
}

/**
 * Kolumna `NUMERIC` z node-pg (STRING, np. `"420.00"`) → `MinorUnits`.
 * Część ułamkowa ≠ 0 (`"420.5"`) ⇒ `MINOR_UNITS_FRACTIONAL` — nigdy obcięcie.
 */
export function fromPgNumeric(value: unknown): MinorUnits {
  if (typeof value === "number") return minorUnits(value)
  return unwrap(parseMinorText(readNumericMinorString(value) ?? undefined), value)
}

/** Wariant bez rzutu: `null` zamiast odmowy (wołający robi fail-closed). */
export function tryFromPgNumeric(value: unknown): MinorUnits | null {
  if (value === null || value === undefined) return null
  try {
    return fromPgNumeric(value)
  } catch (error) {
    if (error instanceof MinorUnitsRefusalError) return null
    throw error
  }
}

export function fromMedusaBigNumber(value: unknown): MinorUnits {
  if (value === null || typeof value !== "object") return fromPgNumeric(value)
  if (BigNumberJS.isBigNumber(value)) {
    if (!value.isFinite()) throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", "non-finite BigNumberJS")
    if (!value.isInteger()) throw new MinorUnitsRefusalError("MINOR_UNITS_FRACTIONAL", "fractional BigNumberJS")
    if (value.abs().gt(String(Number.MAX_SAFE_INTEGER))) {
      throw new MinorUnitsRefusalError("MINOR_UNITS_UNSAFE_INTEGER", "unsafe BigNumberJS")
    }
    // toFixed() bez argumentów zachowuje dokładne cyfry; bez toNumber/valueOf
    // i bez zależności od konfiguracji EXPONENTIAL_AT / DECIMAL_PLACES.
    return fromPgNumeric(value.toFixed())
  }
  const object = value as { readonly raw?: { readonly value?: unknown }; readonly value?: unknown }
  return fromPgNumeric(object.raw?.value ?? object.value)
}

/**
 * Kwota w jednostkach MAJOR jako łańcuch dziesiętny (`"420.50"` PLN) →
 * `MinorUnits` według wykładnika z tabeli ISO 4217 — arytmetyka na łańcuchu,
 * bez float. JPY (0) i KWD (3) NIE są przeliczane ×100. Więcej miejsc po
 * przecinku niż wykładnik (z cyfrą ≠ 0) ⇒ `MINOR_UNITS_FRACTIONAL`.
 */
export function majorDecimalToMinorUnits(
  major: string,
  currency: string
): MinorUnits {
  const exponent = currencyMinorExponent(currency)
  const text = typeof major === "string" ? major.trim() : ""
  if (!NUMERIC_STRING.test(text)) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", major)
  }
  const negative = text.startsWith("-")
  const [intPart, fracPart = ""] = text.replace(/^-/, "").split(".")
  if (/[^0]/.test(fracPart.slice(exponent))) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_FRACTIONAL", major)
  }
  const digits = intPart + fracPart.slice(0, exponent).padEnd(exponent, "0")
  const big = BigInt(digits) * (negative ? -1n : 1n)
  return unwrap(fromBigIntExact(big), major)
}

/** Dokładny iloraz kwot z zaokrągleniem połówek w górę, bez float. */
export function proportionalMinorUnits(
  amount: MinorUnits,
  portion: MinorUnits,
  total: MinorUnits
): MinorUnits {
  if (amount < 0 || portion < 0 || total < 0) {
    throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", "negative proportion")
  }
  if (total === 0) return minorUnits(0)
  const numerator = BigInt(amount) * BigInt(portion)
  const denominator = BigInt(total)
  return unwrap(fromBigIntExact((numerator * 2n + denominator) / (denominator * 2n)), numerator)
}

export function addMinorUnits(left: MinorUnits, right: MinorUnits): MinorUnits {
  return unwrap(fromBigIntExact(BigInt(left) + BigInt(right)), "sum")
}

export function subtractMinorUnits(left: MinorUnits, right: MinorUnits): MinorUnits {
  return unwrap(fromBigIntExact(BigInt(left) - BigInt(right)), "difference")
}

/** Dokładny zapis major według ISO: dzielenie wyłącznie na cyfrach. */
export function minorUnitsToMajorDecimal(amount: MinorUnits, currency: string): string {
  const exponent = currencyMinorExponent(currency)
  const value = BigInt(minorUnits(amount))
  const negative = value < 0n
  const digits = (negative ? -value : value).toString().padStart(exponent + 1, "0")
  return (negative ? "-" : "") + (exponent ? digits.slice(0, -exponent) + "." + digits.slice(-exponent) : digits)
}

/** Procent dziesiętny, zaokrąglenie połówek minor w górę; brak float kwoty. */
export function percentageMinorUnits(amount: MinorUnits, percent: number): MinorUnits {
  minorUnits(amount)
  const ratio = decimalRatio(percent)
  if (amount < 0) throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", amount)
  const numerator = BigInt(amount) * ratio.numerator
  const denominator = 100n * ratio.denominator
  return unwrap(fromBigIntExact((2n * numerator + denominator) / (2n * denominator)), "percentage")
}

/** Lokalizacja bez konwersji kwoty na float, także blisko MAX_SAFE_INTEGER. */
export function formatMinorUnitsLocalized(
  amount: MinorUnits, currency: string, locale: string,
  options: { currencyStyle?: boolean; trimWhole?: boolean } = {}
): string {
  const decimal = minorUnitsToMajorDecimal(amount, currency)
  const [whole, fraction = ""] = decimal.split(".")
  const digits = options.trimWhole && /^0*$/.test(fraction) ? 0 : currencyMinorExponent(currency)
  const formatter = new Intl.NumberFormat(locale, {
    ...(options.currencyStyle ? { style: "currency", currency } : {}),
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  })
  const integer = BigInt(whole)
  const parts = formatter.formatToParts(integer === 0n && decimal.startsWith("-") ? -0 : integer)
  return parts.map(part => part.type === "fraction" ? fraction : part.value).join("")
}

/** Dokładny mnożnik dziesiętny (FX/progi); jawne zaokrąglenie. */
export function multiplyMinorUnitsDecimal(
  amount: MinorUnits, rate: number, rounding: "half-up" | "ceil" = "half-up"
): MinorUnits {
  minorUnits(amount)
  const ratio = decimalRatio(rate)
  if (amount < 0) throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", amount)
  const numerator = BigInt(amount) * ratio.numerator
  const denominator = ratio.denominator
  const result = rounding === "ceil" ? (numerator + denominator - 1n) / denominator
    : (2n * numerator + denominator) / (2n * denominator)
  return unwrap(fromBigIntExact(result), "decimal product")
}

function decimalRatio(value: number): { numerator: bigint; denominator: bigint } {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value))
  if (!match) throw new MinorUnitsRefusalError("MINOR_UNITS_NOT_NUMERIC", value)
  const fraction = match[2] ?? ""
  const exponent = Number(match[3] ?? 0) - fraction.length
  const digits = BigInt(match[1] + fraction)
  return exponent >= 0
    ? { numerator: digits * 10n ** BigInt(exponent), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-exponent) }
}
