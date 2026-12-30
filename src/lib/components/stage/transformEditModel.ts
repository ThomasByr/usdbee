import { baseXformOpKind } from "#lib/render/xformOps.js";
import type { AttributeInfo, ValuePayload } from "#lib/stage/types.js";

export type TransformRowKind = "vec3" | "scalar" | "quat4";

export interface TransformEditorRow {
  attrName: string;
  label: string;
  kind: TransformRowKind;
  typeName: string;
  values: number[];
  readable: boolean;
  expectedCount: number;
}

const VEC3_TYPES = new Set(["double3", "float3", "half3"]);
const SCALAR_TYPES = new Set(["double", "float", "half"]);
const QUAT_TYPES = new Set(["quatf", "quatd", "quath"]);
const WRITE_TYPES = new Set([...VEC3_TYPES, ...SCALAR_TYPES, ...QUAT_TYPES]);

const VEC3_BASES = new Set([
  "translate",
  "scale",
  "rotateXYZ",
  "rotateXZY",
  "rotateYXZ",
  "rotateYZX",
  "rotateZXY",
  "rotateZYX",
]);
const SCALAR_BASES = new Set([
  "translateX",
  "translateY",
  "translateZ",
  "scaleX",
  "scaleY",
  "scaleZ",
  "rotateX",
  "rotateY",
  "rotateZ",
]);

export function rowWriteTypeName(typeName: string): string | null {
  return WRITE_TYPES.has(typeName) ? typeName : null;
}

export function parseTransformRowInput(raw: string, expectedLen: number): number[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const tokens = trimmed.split(/[\s,]+/);
  if (tokens.length !== expectedLen) return null;
  const values: number[] = [];
  for (const token of tokens) {
    if (token.length === 0) return null;
    const value = Number(token);
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  return values;
}

interface RowSpec {
  kind: TransformRowKind;
  expectedCount: number;
  fallback: number[];
}

function rowSpec(entry: string, typeName: string): RowSpec | null {
  const base = baseXformOpKind(entry);
  if (base === null) return null;
  if (base === "orient") {
    return QUAT_TYPES.has(typeName) ? { kind: "quat4", expectedCount: 4, fallback: [1, 0, 0, 0] } : null;
  }
  if (VEC3_BASES.has(base)) {
    if (!VEC3_TYPES.has(typeName)) return null;
    return { kind: "vec3", expectedCount: 3, fallback: base === "scale" ? [1, 1, 1] : [0, 0, 0] };
  }
  if (SCALAR_BASES.has(base)) {
    if (!SCALAR_TYPES.has(typeName)) return null;
    return { kind: "scalar", expectedCount: 1, fallback: base.startsWith("scale") ? [1] : [0] };
  }
  return null;
}

export function buildTransformRows(order: string[], attrs: AttributeInfo[]): TransformEditorRow[] {
  const rows: TransformEditorRow[] = [];
  const seen = new Set<string>();
  for (const entry of order) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    if (entry.includes("!") || !entry.startsWith("xformOp:")) continue;
    const attr = attrs.find((a) => a.name === entry);
    if (!attr) continue;
    const spec = rowSpec(entry, attr.type_name);
    if (!spec) continue;
    const data = attr.value.data;
    let values: number[];
    let readable = true;
    if (spec.kind === "scalar") {
      if (typeof data === "number" && Number.isFinite(data)) {
        values = [data];
      } else {
        values = spec.fallback.slice();
        readable = false;
      }
    } else if (
      Array.isArray(data) &&
      data.length === spec.expectedCount &&
      data.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      values = (data as number[]).slice();
    } else {
      values = spec.fallback.slice();
      readable = false;
    }
    rows.push({
      attrName: entry,
      label: entry.slice("xformOp:".length),
      kind: spec.kind,
      typeName: attr.type_name,
      values,
      readable,
      expectedCount: spec.expectedCount,
    });
  }
  return rows;
}

export function rowValuePayload(row: TransformEditorRow, values: number[]): ValuePayload | null {
  if (rowWriteTypeName(row.typeName) === null) return null;
  if (values.length !== row.expectedCount) return null;
  if (!values.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  return {
    type: row.typeName,
    data: row.kind === "scalar" ? values[0] : values.slice(),
  };
}
