import { describe, expect, it } from "vitest";
import { formatCompactCount } from "./compactCount";

describe("formatCompactCount", () => {
  it("keeps counts below 1000 exact", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(1)).toBe("1");
    expect(formatCompactCount(999)).toBe("999");
  });

  it("formats thousands with one decimal and trims a trailing .0", () => {
    expect(formatCompactCount(1000)).toBe("1K");
    expect(formatCompactCount(1100)).toBe("1.1K");
    expect(formatCompactCount(12_340)).toBe("12.3K");
  });

  it("uses M, B and T units", () => {
    expect(formatCompactCount(1_000_000)).toBe("1M");
    expect(formatCompactCount(1_200_000)).toBe("1.2M");
    expect(formatCompactCount(1_500_000_000)).toBe("1.5B");
    expect(formatCompactCount(2_300_000_000_000)).toBe("2.3T");
  });

  it("carries a rounded 1000 into the next unit", () => {
    expect(formatCompactCount(999_950)).toBe("1M");
    expect(formatCompactCount(999_999_999)).toBe("1B");
  });

  it("caps at T for extreme counts", () => {
    expect(formatCompactCount(1_000_000_000_000_000)).toBe("1000T");
  });

  it("returns 0 for negative and non-finite counts", () => {
    expect(formatCompactCount(-1)).toBe("0");
    expect(formatCompactCount(-1000)).toBe("0");
    expect(formatCompactCount(Number.NaN)).toBe("0");
    expect(formatCompactCount(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatCompactCount(Number.NEGATIVE_INFINITY)).toBe("0");
  });
});
