import type { LightInfo } from "../stage/types";

export type LightUnits = "usd" | "raw";

// USD LightAPI defaults (UsdLux schema).
const USD_DEFAULT_RADIUS = 0.05;
const USD_DEFAULT_CYLINDER_LENGTH = 1.0;
const USD_DEFAULT_DISTANT_ANGLE_DEGREES = 0.53;

// Converts a USD LightAPI luminance (nits after exposure) into the units
// three's light classes consume by kind.
export function usdLightIntensity(info: LightInfo): number {
  const luminance = info.intensity * 2 ** info.exposure;

  switch (info.kind) {
    case "rect":
      return luminance;
    case "sphere":
    case "disk": {
      const radius = info.radius ?? USD_DEFAULT_RADIUS;
      return luminance * Math.PI * radius * radius;
    }
    case "cylinder": {
      const radius = info.radius ?? USD_DEFAULT_RADIUS;
      const length = info.length ?? USD_DEFAULT_CYLINDER_LENGTH;
      return luminance * (Math.PI / 2) * radius * length;
    }
    case "distant": {
      if (info.normalize) return luminance;
      const angle = info.angle ?? USD_DEFAULT_DISTANT_ANGLE_DEGREES;
      const halfAngle = (angle * Math.PI) / 180 / 2;
      return luminance * Math.PI * Math.sin(halfAngle) ** 2;
    }
    case "dome":
      return info.texture_file ? luminance : luminance * Math.PI;
  }
}
