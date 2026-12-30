import { describe, expect, it } from "vitest";
import type { AttributeInfo } from "#lib/stage/types.js";
import {
  buildTransformRows,
  parseTransformRowInput,
  rowValuePayload,
  rowWriteTypeName,
} from "./transformEditModel.js";

function attr(name: string, typeName: string, data: unknown): AttributeInfo {
  return {
    name,
    type_name: typeName,
    variability: "varying",
    authored: true,
    value: { type: typeName, data },
  };
}

function orderAttr(entries: string[]): AttributeInfo {
  return {
    name: "xformOpOrder",
    type_name: "token[]",
    variability: "uniform",
    authored: true,
    value: { type: "token_array", data: entries },
  };
}

describe("rowWriteTypeName", () => {
  it("accepts every transform row write type", () => {
    for (const typeName of [
      "double3",
      "float3",
      "half3",
      "double",
      "float",
      "half",
      "quatf",
      "quatd",
      "quath",
    ]) {
      expect(rowWriteTypeName(typeName)).toBe(typeName);
    }
  });

  it("rejects non-transform types", () => {
    for (const typeName of ["int", "matrix4d", "token", "point3d", "string", ""]) {
      expect(rowWriteTypeName(typeName)).toBeNull();
    }
  });
});

describe("parseTransformRowInput", () => {
  it("parses comma and whitespace separated finite numbers", () => {
    expect(parseTransformRowInput("1, 2, 3", 3)).toEqual([1, 2, 3]);
    expect(parseTransformRowInput("1  2\t3", 3)).toEqual([1, 2, 3]);
    expect(parseTransformRowInput("-0.5, 1e-3, 4", 3)).toEqual([-0.5, 0.001, 4]);
    expect(parseTransformRowInput("2.5", 1)).toEqual([2.5]);
  });

  it("rejects empty, wrong-length and non-finite input", () => {
    expect(parseTransformRowInput("", 3)).toBeNull();
    expect(parseTransformRowInput("1, 2", 3)).toBeNull();
    expect(parseTransformRowInput("1, 2, 3, 4", 3)).toBeNull();
    expect(parseTransformRowInput("1, abc, 3", 3)).toBeNull();
    expect(parseTransformRowInput("1, , 3", 3)).toBeNull();
    expect(parseTransformRowInput("1, 2, Infinity", 3)).toBeNull();
    expect(parseTransformRowInput("1, 2, NaN", 3)).toBeNull();
  });

  it("rejects leading, trailing, or consecutive-only separators without inventing zero", () => {
    expect(parseTransformRowInput(",1,2", 3)).toBeNull();
    expect(parseTransformRowInput(" , 1, 2", 3)).toBeNull();
    expect(parseTransformRowInput("1,2,", 3)).toBeNull();
    expect(parseTransformRowInput("1, 2, 3", 3)).toEqual([1, 2, 3]);
  });
});

describe("buildTransformRows", () => {
  it("builds rows in order and skips unsupported op kinds", () => {
    const order = [
      "xformOp:translate",
      "xformOp:translateX",
      "xformOp:scaleX",
      "xformOp:rotateZYX",
      "xformOp:orient",
      "xformOp:transform",
    ];
    const attrs = [
      orderAttr(order),
      attr("xformOp:translate", "double3", [1, 2, 3]),
      attr("xformOp:translateX", "float", 2.5),
      attr("xformOp:scaleX", "half", 1.5),
      attr("xformOp:rotateZYX", "float3", [10, 20, 30]),
      attr("xformOp:orient", "quatf", [1, 0, 0, 0]),
      attr("xformOp:transform", "matrix4d", Array(16).fill(0)),
    ];

    const rows = buildTransformRows(order, attrs);

    expect(rows.map((r) => r.attrName)).toEqual([
      "xformOp:translate",
      "xformOp:translateX",
      "xformOp:scaleX",
      "xformOp:rotateZYX",
      "xformOp:orient",
    ]);
    expect(rows[0]).toMatchObject({ label: "translate", kind: "vec3", values: [1, 2, 3] });
    expect(rows[1]).toMatchObject({
      kind: "scalar",
      typeName: "float",
      values: [2.5],
      expectedCount: 1,
      readable: true,
    });
    expect(rows[2]).toMatchObject({ kind: "scalar", typeName: "half", values: [1.5] });
    expect(rows[3]).toMatchObject({ kind: "vec3", typeName: "float3", values: [10, 20, 30] });
    expect(rows[4]).toMatchObject({ kind: "quat4", values: [1, 0, 0, 0], expectedCount: 4 });
  });

  it("keeps the full attribute name and namespaced label", () => {
    const order = ["xformOp:translate:pivot"];
    const attrs = [orderAttr(order), attr("xformOp:translate:pivot", "double3", [1, 2, 3])];

    const [row] = buildTransformRows(order, attrs);

    expect(row.attrName).toBe("xformOp:translate:pivot");
    expect(row.label).toBe("translate:pivot");
    expect(row.values).toEqual([1, 2, 3]);
  });

  it("skips markers, non-xform entries, missing attrs, mismatched types and duplicates", () => {
    const order = [
      "!resetXformStack!",
      "!invert!xformOp:translate",
      "visibility",
      "xformOp:translate",
      "xformOp:translate",
      "xformOp:translateX",
      "xformOp:scale",
    ];
    const attrs = [
      orderAttr(order),
      attr("visibility", "token", "inherited"),
      attr("xformOp:translate", "double3", [1, 2, 3]),
      attr("xformOp:translateX", "int", 2),
    ];

    const rows = buildTransformRows(order, attrs);

    expect(rows.map((r) => r.attrName)).toEqual(["xformOp:translate"]);
  });

  it("falls back to neutral values when the value is unreadable", () => {
    const order = ["xformOp:scale", "xformOp:orient"];
    const attrs = [
      orderAttr(order),
      attr("xformOp:scale", "float3", null),
      attr("xformOp:orient", "quatf", null),
    ];

    const rows = buildTransformRows(order, attrs);

    expect(rows[0]).toMatchObject({ readable: false, values: [1, 1, 1] });
    expect(rows[1]).toMatchObject({ readable: false, values: [1, 0, 0, 0] });
  });
});

describe("rowValuePayload", () => {
  it("writes scalar rows as a number", () => {
    const row = {
      attrName: "xformOp:translateX",
      label: "translateX",
      kind: "scalar" as const,
      typeName: "float",
      values: [1],
      readable: true,
      expectedCount: 1,
    };

    expect(rowValuePayload(row, [2.5])).toEqual({ type: "float", data: 2.5 });
  });

  it("copies vector data into a fresh payload array", () => {
    const row = {
      attrName: "xformOp:translate",
      label: "translate",
      kind: "vec3" as const,
      typeName: "double3",
      values: [0, 0, 0],
      readable: true,
      expectedCount: 3,
    };
    const values = [1, 2, 3];

    const payload = rowValuePayload(row, values);

    expect(payload).toEqual({ type: "double3", data: [1, 2, 3] });
    expect(payload!.data).not.toBe(values);
  });

  it("returns null on length mismatch, non-finite values or unsupported type", () => {
    const row = {
      attrName: "xformOp:translate",
      label: "translate",
      kind: "vec3" as const,
      typeName: "double3",
      values: [0, 0, 0],
      readable: true,
      expectedCount: 3,
    };

    expect(rowValuePayload(row, [1, 2])).toBeNull();
    expect(rowValuePayload(row, [1, 2, Number.NaN])).toBeNull();
    expect(rowValuePayload({ ...row, typeName: "int" }, [1, 2, 3])).toBeNull();
  });
});
