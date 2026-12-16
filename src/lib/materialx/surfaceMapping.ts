// Maps one parsed MaterialX material onto the PreviewSurface payload the
// renderer already consumes (Rust materials.rs serializes the same shape), so a
// .mtlx material draws through the existing converter with no new render path.
// Channels the payload cannot express are reported by their MaterialX input
// name for the user-facing notice, never dropped silently.

import type { PreviewSurface, TextureInput, ValuePayload } from "../stage/types";
import type { MtlxMaterial } from "./document";

// PreviewSurface field names, in the two spellings the payload uses: USD's
// camelCase texture inputs (TEXTURE_SLOTS keys by these) and the payload's own
// snake_case fields.
type Channel =
  | "diffuse_color"
  | "emissive_color"
  | "specular_color"
  | "metallic"
  | "roughness"
  | "opacity"
  | "ior"
  | "clearcoat"
  | "clearcoat_roughness"
  | "normal"
  | "transmission"
  | "transmission_color";

// MaterialX surface input -> payload channel. Every alias MaterialX allows for
// the same authored value is listed here.
const INPUT_CHANNELS: Record<string, Channel> = {
  base_color: "diffuse_color",
  baseColor: "diffuse_color",
  metalness: "metallic",
  base_metalness: "metallic",
  specular_roughness: "roughness",
  roughness: "roughness",
  opacity: "opacity",
  geometry_opacity: "opacity",
  emission_color: "emissive_color",
  emission: "emissive_color",
  specular_color: "specular_color",
  ior: "ior",
  specular_ior: "ior",
  specular_IOR: "ior",
  coat: "clearcoat",
  coating: "clearcoat",
  coat_roughness: "clearcoat_roughness",
  coating_roughness: "clearcoat_roughness",
  normal: "normal",
  transmission: "transmission",
  transmission_weight: "transmission",
  transmission_color: "transmission_color",
};

// The channels a map can feed. No MaterialX surface input maps a map to ior,
// and a clearcoat map stays unmapped until an asset authors one.
const TEXTURE_INPUTS: Partial<Record<Channel, string>> = {
  diffuse_color: "diffuseColor",
  emissive_color: "emissiveColor",
  specular_color: "specularColor",
  metallic: "metallic",
  roughness: "roughness",
  opacity: "opacity",
  normal: "normal",
};

export interface SurfaceMapping {
  surface: PreviewSurface | null;
  ignored: string[];
}

const COLOR_COMPONENTS = 3;

export function mapToPreviewSurface(material: MtlxMaterial, baseDir: string): SurfaceMapping {
  const surface = unauthoredSurface();
  // Names this mapping represents; everything else the document authored has to
  // be reported, so no channel and no texture vanishes without a word.
  const represented = new Set<string>();
  const slots = new Set<string>();

  for (const [name, constant] of material.constants) {
    if (applyConstant(surface, name, constant)) represented.add(name);
  }

  for (const image of material.images) {
    const channel = INPUT_CHANNELS[image.name];
    const slot = channel ? TEXTURE_INPUTS[channel] : undefined;
    // An empty path fills no slot; the input is still authored, so the report
    // below names it.
    if (!slot || !image.file_path || slots.has(slot)) continue;
    slots.add(slot);
    const colorSpace = channel === "normal" ? "raw" : image.color_space;
    surface.textures.push(textureInput(slot, image.file_path, colorSpace, baseDir));
    represented.add(image.name);
  }

  // document.ts already lists only the normalmap-fed images here; a graph that
  // reached the input by another name is not this channel.
  for (const normalMap of material.normalMaps) {
    if (INPUT_CHANNELS[normalMap.name] !== "normal" || !normalMap.file_path) continue;
    if (slots.has("normal")) continue;
    slots.add("normal");
    surface.textures.push(textureInput("normal", normalMap.file_path, "raw", baseDir));
    represented.add(normalMap.name);
  }

  const ignored = [...new Set([...material.authoredInputs, ...material.unresolved])]
    .filter((name) => !represented.has(name))
    .sort();
  return { surface: represented.size > 0 ? surface : null, ignored };
}

// Unauthored channels stay null: the converter already knows what null means
// per slot, and copying USD defaults here would claim authorship.
function unauthoredSurface(): PreviewSurface {
  return {
    diffuse_color: null,
    roughness: null,
    metallic: null,
    opacity: null,
    normal: null,
    textures: [],
    emissive_color: null,
    specular_color: null,
    clearcoat: null,
    clearcoat_roughness: null,
    opacity_threshold: null,
    ior: null,
    occlusion: null,
    transmission: null,
    transmission_color: null,
  };
}

// Answers false when the constant cannot fill its channel, so the caller can
// report the input.
function applyConstant(
  surface: PreviewSurface,
  input: string,
  constant: { value: number[]; type: string },
): boolean {
  const channel = INPUT_CHANNELS[input];
  if (!channel) return false;

  switch (channel) {
    case "diffuse_color":
    case "emissive_color":
    case "specular_color":
    case "transmission_color": {
      if (constant.value.length < COLOR_COMPONENTS) return false;
      const payload: ValuePayload = {
        type: "color3f",
        data: constant.value.slice(0, COLOR_COMPONENTS),
      };
      surface[channel] = payload;
      return true;
    }
    // A normal is a vector the payload carries as a texture only, never as a
    // constant.
    case "normal":
      return false;
    default: {
      const [value] = constant.value;
      if (value === undefined) return false;
      surface[channel] = value;
      return true;
    }
  }
}

function textureInput(input: string, filePath: string, colorSpace: string, baseDir: string): TextureInput {
  return {
    input,
    file_path: resolvePath(filePath, baseDir),
    st_primvar: "st",
    wrap_s: null,
    wrap_t: null,
    uv_transform: null,
    value_scale: null,
    value_bias: null,
    color_space: colorSpace,
  };
}

const ABSOLUTE_PATH = /^(?:[\\/]|[A-Za-z]:[\\/])/;

// document.ts already joined the document's folder, so only a path that is
// still relative needs the base folder. The file is never checked: a missing
// map still fills its slot and the loader fails soft.
function resolvePath(filePath: string, baseDir: string): string {
  if (!filePath || !baseDir || ABSOLUTE_PATH.test(filePath)) return filePath;
  const separator = baseDir.includes("\\") ? "\\" : "/";
  return `${baseDir.replace(/[\\/]+$/, "")}${separator}${filePath}`;
}
