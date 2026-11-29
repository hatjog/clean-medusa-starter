/**
 * v1.17.0 Story 5.1 (FR-12 T2, AD-63, ADR-263) — moduł granicy kwot.
 * Kontrole ujemne KU-63.5 (ułamek = odmowa z kodem, nie obcięcie) i KU-63.7
 * (wykładnik z jednej tabeli ISO 4217; JPY/KWD bez ×100).
 */
import {
  ISO_4217_MINOR_EXPONENT,
  MinorUnitsRefusalError,
  currencyMinorExponent,
  fromPgInt8,
  fromPgNumeric,
  majorDecimalToMinorUnits,
  minorUnits,
  numericMinorStringToSafeInteger,
  readDatabaseMinorInteger,
  tryFromPgNumeric,
} from "../numeric-minor"

function refusalCode(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (error) {
    if (error instanceof MinorUnitsRefusalError) return error.code
    throw error
  }
}

describe("Story 5.1 AC2 — moduł granicy MinorUnits", () => {
  it("KU-63.1: NUMERIC '420.00' z node-pg → 420 bez float", () => {
    const v = fromPgNumeric("420.00")
    expect(v).toBe(420)
    expect(Number.isSafeInteger(v)).toBe(true)
  })

  it("KU-63.5: '420.5' → odmowa MINOR_UNITS_FRACTIONAL, nigdy obcięcie", () => {
    expect(refusalCode(() => fromPgNumeric("420.5"))).toBe("MINOR_UNITS_FRACTIONAL")
    expect(tryFromPgNumeric("420.5")).toBeNull()
    expect(numericMinorStringToSafeInteger("420.5")).toBeNull()
    expect(numericMinorStringToSafeInteger("-0.5")).toBeNull()
    expect(readDatabaseMinorInteger("25000.5")).toBeNull()
  })

  it("KU-63.5: ułamek w liczbie z pamięci też jest odmową", () => {
    expect(refusalCode(() => minorUnits(420.5))).toBe("MINOR_UNITS_FRACTIONAL")
  })

  it("wartość poza bezpiecznym zakresem → MINOR_UNITS_UNSAFE_INTEGER", () => {
    expect(refusalCode(() => fromPgNumeric("9007199254740993"))).toBe(
      "MINOR_UNITS_UNSAFE_INTEGER"
    )
    expect(refusalCode(() => fromPgInt8("9007199254740993"))).toBe(
      "MINOR_UNITS_UNSAFE_INTEGER"
    )
    expect(fromPgNumeric("9007199254740991")).toBe(9007199254740991)
  })

  it("wartość nieczytelna → MINOR_UNITS_NOT_NUMERIC, nigdy 0", () => {
    expect(refusalCode(() => fromPgNumeric("nie-liczba"))).toBe("MINOR_UNITS_NOT_NUMERIC")
    expect(refusalCode(() => fromPgNumeric(null))).toBe("MINOR_UNITS_NOT_NUMERIC")
    expect(refusalCode(() => fromPgInt8("12.00"))).toBe("MINOR_UNITS_NOT_NUMERIC")
    expect(tryFromPgNumeric(undefined)).toBeNull()
  })

  it("fromPgInt8: string int8 z node-pg, bigint i bezpieczny number", () => {
    expect(fromPgInt8("42000")).toBe(42000)
    expect(fromPgInt8(42000n)).toBe(42000)
    expect(fromPgInt8(7)).toBe(7)
    expect(Object.is(fromPgInt8("-0"), 0)).toBe(true)
  })

  it("KU-63.7: wykładnik z jednej tabeli ISO 4217 — JPY 0, KWD 3, PLN 2", () => {
    expect(ISO_4217_MINOR_EXPONENT.JPY).toBe(0)
    expect(ISO_4217_MINOR_EXPONENT.KWD).toBe(3)
    expect(currencyMinorExponent("pln")).toBe(2)
    expect(refusalCode(() => currencyMinorExponent("XYZ"))).toBe(
      "MINOR_UNITS_UNKNOWN_CURRENCY"
    )
  })

  it("KU-63.7: JPY i KWD nie są przeliczane ×100", () => {
    expect(majorDecimalToMinorUnits("420", "JPY")).toBe(420)
    expect(majorDecimalToMinorUnits("1.234", "KWD")).toBe(1234)
    expect(majorDecimalToMinorUnits("420.50", "PLN")).toBe(42050)
    expect(majorDecimalToMinorUnits("0.1", "EUR")).toBe(10)
    expect(refusalCode(() => majorDecimalToMinorUnits("420.5", "JPY"))).toBe(
      "MINOR_UNITS_FRACTIONAL"
    )
    expect(refusalCode(() => majorDecimalToMinorUnits("1.2345", "KWD"))).toBe(
      "MINOR_UNITS_FRACTIONAL"
    )
  })
})
