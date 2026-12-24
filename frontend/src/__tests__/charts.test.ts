import { describe, expect, it } from "vitest";
import { fmtNum } from "../views/charts";

describe("chart number format", () => {
  it("writes zero as 0", () => {
    expect(fmtNum(0)).toBe("0");
    expect(fmtNum(-0)).toBe("0");
  });
  it("drops trailing zeros below one", () => {
    expect(fmtNum(0.5)).toBe("0.5");
    expect(fmtNum(0.75)).toBe("0.75");
    expect(fmtNum(0.25)).toBe("0.25");
    expect(fmtNum(0.1)).toBe("0.1");
    expect(fmtNum(-0.5)).toBe("-0.5");
  });
  it("keeps three significant digits below one", () => {
    expect(fmtNum(0.123456)).toBe("0.123");
    expect(fmtNum(0.9375)).toBe("0.938");
    expect(fmtNum(0.001)).toBe("0.001");
    expect(fmtNum(0.00123456)).toBe("0.00123");
  });
  it("keeps up to two decimals from one to a hundred", () => {
    expect(fmtNum(1)).toBe("1");
    expect(fmtNum(1.25)).toBe("1.25");
    expect(fmtNum(1.5)).toBe("1.5");
    expect(fmtNum(10)).toBe("10");
    expect(fmtNum(42.123)).toBe("42.12");
  });
  it("rounds to whole numbers up to a million", () => {
    expect(fmtNum(100)).toBe("100");
    expect(fmtNum(1234.4)).toBe("1234");
    expect(fmtNum(999999)).toBe("999999");
  });
  it("uses exponents for very small and very large values", () => {
    expect(fmtNum(1e6)).toBe("1e+6");
    expect(fmtNum(2.5e7)).toBe("2.5e+7");
    expect(fmtNum(1234567)).toBe("1.23e+6");
    expect(fmtNum(0.0005)).toBe("5e-4");
    expect(fmtNum(1.234e-5)).toBe("1.23e-5");
    expect(fmtNum(-3e-9)).toBe("-3e-9");
  });
  it("passes through non-finite values", () => {
    expect(fmtNum(NaN)).toBe("NaN");
    expect(fmtNum(Infinity)).toBe("Infinity");
  });
  it("labels a 0..1.25 axis consistently", () => {
    expect([0, 0.25, 0.5, 0.75, 1, 1.25].map(fmtNum)).toEqual(["0", "0.25", "0.5", "0.75", "1", "1.25"]);
  });
});
