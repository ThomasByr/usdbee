import { describe, expect, it } from "vitest";
import type { LightInfo } from "../stage/types";
import { usdLightIntensity } from "./lightUnits";

function light(overrides: Partial<LightInfo>): LightInfo {
  return {
    path: "/Scene/Light",
    kind: "sphere",
    intensity: 1,
    exposure: 0,
    color: [1, 1, 1],
    enabled: true,
    normalize: false,
    casts_shadow: false,
    ...overrides,
  };
}

describe("usdLightIntensity", () => {
  it("keeps rect luminance 1:1 with exposure stops", () => {
    expect(usdLightIntensity(light({ kind: "rect", intensity: 3, exposure: 2 }))).toBeCloseTo(12, 10);
  });

  it("converts sphere and disk lights from luminance to candela", () => {
    for (const kind of ["sphere", "disk"] as const) {
      expect(usdLightIntensity(light({ kind, intensity: 2, exposure: 1, radius: 0.25 }))).toBeCloseTo(
        4 * Math.PI * 0.25 ** 2,
        10,
      );
    }
  });

  it("uses the USD default radius for sphere and disk lights without a radius", () => {
    for (const kind of ["sphere", "disk"] as const) {
      expect(usdLightIntensity(light({ kind, intensity: 2, exposure: 0 }))).toBeCloseTo(
        2 * Math.PI * 0.05 ** 2,
        10,
      );
    }
  });

  it("converts cylinder lights using radius and length", () => {
    expect(
      usdLightIntensity(light({ kind: "cylinder", intensity: 1.5, exposure: 0, radius: 0.2, length: 3 })),
    ).toBeCloseTo(1.5 * (Math.PI / 2) * 0.2 * 3, 10);
  });

  it("uses the USD default radius and length for cylinder lights", () => {
    expect(usdLightIntensity(light({ kind: "cylinder", intensity: 1, exposure: 0 }))).toBeCloseTo(
      (Math.PI / 2) * 0.05 * 1.0,
      10,
    );
  });

  it("keeps a normalized distant light's luminance", () => {
    expect(
      usdLightIntensity(light({ kind: "distant", intensity: 2, exposure: 1, normalize: true, angle: 10 })),
    ).toBeCloseTo(4, 10);
  });

  it("converts an unnormalized distant light by its angular radius", () => {
    expect(
      usdLightIntensity(light({ kind: "distant", intensity: 2, exposure: 0, normalize: false, angle: 60 })),
    ).toBeCloseTo(2 * Math.PI * Math.sin(Math.PI / 6) ** 2, 10);
  });

  it("uses the USD default distant angle when none is authored", () => {
    const halfAngle = (0.53 * Math.PI) / 180 / 2;
    expect(usdLightIntensity(light({ kind: "distant", intensity: 2, exposure: 0 }))).toBeCloseTo(
      2 * Math.PI * Math.sin(halfAngle) ** 2,
      10,
    );
  });

  it("keeps a textured dome's luminance for environment intensity", () => {
    expect(
      usdLightIntensity(light({ kind: "dome", intensity: 3, exposure: 1, texture_file: "/tex/sky.png" })),
    ).toBeCloseTo(6, 10);
  });

  it("converts an untextured dome to ambient radiance", () => {
    expect(usdLightIntensity(light({ kind: "dome", intensity: 3, exposure: 1 }))).toBeCloseTo(
      6 * Math.PI,
      10,
    );
  });
});
