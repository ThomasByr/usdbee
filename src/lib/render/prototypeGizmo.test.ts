import { describe, expect, it } from "vitest";
import * as THREE from "three";
import type { RenderNode } from "#lib/stage/types.js";
import { matricesClose } from "./xformOps.js";
import {
  findPrototypeContext,
  isSyntheticPrototypePath,
  prototypeWarningText,
  representativeRenderPath,
  resolveGizmoNodeForPrototype,
  targetLocalForPrototypeDelta,
  type PrototypeContext,
} from "./prototypeGizmo.js";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function manifestNode(path: string, extra: Partial<RenderNode> = {}): RenderNode {
  return {
    path,
    name: path.split("/").pop() ?? "",
    type_name: "Xform",
    has_geometry: false,
    animated: false,
    geometry_animated: false,
    material: null,
    double_sided: false,
    instances: [],
    transform: IDENTITY,
    visible: true,
    children: [],
    ...extra,
  };
}

function instancer(path: string, extra: Partial<RenderNode> = {}): RenderNode {
  return manifestNode(path, { type_name: "PointInstancer", ...extra });
}

const CHESS_CTX: PrototypeContext = {
  instancerPath: "/ChessSet/Black/Pawns",
  prototypePath: "/ChessSet/Black/Pawns/Pawn",
  prototypeTreePath: "/ChessSet/Black/Pawns/Pawn",
  protoIndex: 0,
  instanceCount: 8,
};

describe("findPrototypeContext", () => {
  const chess: RenderNode[] = [
    manifestNode("/ChessSet", {
      children: [
        manifestNode("/ChessSet/Black", {
          children: [
            instancer("/ChessSet/Black/Pawns", {
              prototype_paths: ["/ChessSet/Black/Pawns/Pawn"],
              prototype_instance_counts: [8],
              children: [manifestNode("/ChessSet/Black/Pawns/__proto_0")],
            }),
            manifestNode("/ChessSet/Black/King"),
          ],
        }),
      ],
    }),
  ];

  it("resolves the chess pawn prototype child to its context", () => {
    expect(findPrototypeContext("/ChessSet/Black/Pawns/Pawn", chess)).toEqual(CHESS_CTX);
  });

  it("resolves a prototype descendant with the prototype root's tree path", () => {
    expect(findPrototypeContext("/ChessSet/Black/Pawns/Pawn/geom", chess)).toEqual(CHESS_CTX);
  });

  it("returns null for non-prototype paths", () => {
    expect(findPrototypeContext("/ChessSet/Black/King", chess)).toBeNull();
    expect(findPrototypeContext("/ChessSet/Black/Pawns/OtherChild", chess)).toBeNull();
  });

  it("uses prototype order instead of alphabetical order for protoIndex", () => {
    const manifest = [
      instancer("/Pawns", {
        prototype_paths: ["/Pawns/PawnTall", "/Pawns/Pawn"],
        prototype_instance_counts: [2, 6],
      }),
    ];
    expect(findPrototypeContext("/Pawns/PawnTall", manifest)).toEqual({
      instancerPath: "/Pawns",
      prototypePath: "/Pawns/PawnTall",
      prototypeTreePath: "/Pawns/PawnTall",
      protoIndex: 0,
      instanceCount: 2,
    });
    expect(findPrototypeContext("/Pawns/Pawn", manifest)).toEqual({
      instancerPath: "/Pawns",
      prototypePath: "/Pawns/Pawn",
      prototypeTreePath: "/Pawns/Pawn",
      protoIndex: 1,
      instanceCount: 6,
    });
  });

  it("matches an external prototype through the instancer leaf base", () => {
    const manifest = [
      instancer("/Inst", {
        prototype_paths: ["/Shared/ProtoPawn"],
        prototype_instance_counts: [4],
        children: [manifestNode("/Inst/ProtoPawn")],
      }),
    ];
    expect(findPrototypeContext("/Inst/ProtoPawn", manifest)).toEqual({
      instancerPath: "/Inst",
      prototypePath: "/Shared/ProtoPawn",
      prototypeTreePath: "/Inst/ProtoPawn",
      protoIndex: 0,
      instanceCount: 4,
    });
  });

  it("keeps the longest matching prototype tree path", () => {
    const manifest = [
      instancer("/A", {
        prototype_paths: ["/A/Parent"],
        prototype_instance_counts: [1],
        children: [
          manifestNode("/A/Parent", {
            children: [
              instancer("/A/Parent/Child", {
                prototype_paths: ["/A/Parent/Child/Leaf"],
                prototype_instance_counts: [3],
              }),
            ],
          }),
        ],
      }),
    ];
    expect(findPrototypeContext("/A/Parent/Child/Leaf", manifest)).toEqual({
      instancerPath: "/A/Parent/Child",
      prototypePath: "/A/Parent/Child/Leaf",
      prototypeTreePath: "/A/Parent/Child/Leaf",
      protoIndex: 0,
      instanceCount: 3,
    });
  });
});

describe("representativeRenderPath", () => {
  it("maps a prototype root and its descendants to the synthetic subtree", () => {
    expect(representativeRenderPath("/ChessSet/Black/Pawns/Pawn", CHESS_CTX)).toBe(
      "/ChessSet/Black/Pawns/__proto_0",
    );
    expect(representativeRenderPath("/ChessSet/Black/Pawns/Pawn/geom", CHESS_CTX)).toBe(
      "/ChessSet/Black/Pawns/__proto_0/geom",
    );
  });
});

describe("prototypeWarningText", () => {
  it("formats singular and plural instance counts", () => {
    expect(prototypeWarningText(null)).toBeNull();
    expect(
      prototypeWarningText({
        ...CHESS_CTX,
        prototypePath: "/P",
        instanceCount: 1,
      }),
    ).toBe("Prototype edit — affects 1 instance of /P");
    expect(
      prototypeWarningText({
        ...CHESS_CTX,
        prototypePath: "/P",
        instanceCount: 8,
      }),
    ).toBe("Prototype edit — affects 8 instances of /P");
  });
});

describe("isSyntheticPrototypePath", () => {
  it("recognizes synthetic prototype segments only", () => {
    expect(isSyntheticPrototypePath("/A/__proto_0/B")).toBe(true);
    expect(isSyntheticPrototypePath("/A/Pawn")).toBe(false);
    expect(isSyntheticPrototypePath("")).toBe(false);
  });
});

describe("targetLocalForPrototypeDelta", () => {
  it("cancels the group and instance matrices for any instance", () => {
    const group = new THREE.Matrix4().makeRotationY(0.4).setPosition(50, 1, -20);
    const proto = new THREE.Matrix4().makeRotationX(0.3).setPosition(0.5, 2, 0);
    const delta = new THREE.Matrix4().makeRotationZ(0.25).setPosition(0.1, 0.2, 0.3);
    const inst1 = new THREE.Matrix4().makeTranslation(3, -2, 7);
    const inst2 = new THREE.Matrix4().makeRotationX(-0.8).setPosition(-4, 6, 1);
    const expected = proto.clone().multiply(delta).toArray();

    const run = (inst: THREE.Matrix4) => {
      const start = group.clone().multiply(inst).multiply(proto);
      const end = start.clone().multiply(delta);
      return targetLocalForPrototypeDelta(proto.toArray(), start.toArray(), end.toArray());
    };

    const t1 = run(inst1);
    const t2 = run(inst2);
    expect(matricesClose(t1, expected)).toBe(true);
    expect(matricesClose(t2, expected)).toBe(true);
    expect(matricesClose(t1, t2)).toBe(true);
  });
});

describe("resolveGizmoNodeForPrototype", () => {
  it("resolves the representative node for the matching selection and context", () => {
    const loadedGroup = new THREE.Group();
    const rep = new THREE.Group();
    rep.name = "/ChessSet/Black/Pawns/__proto_0";
    loadedGroup.add(rep);
    const fallback = new THREE.Group();

    const resolved = resolveGizmoNodeForPrototype(
      fallback,
      loadedGroup,
      "/ChessSet/Black/Pawns/Pawn",
      CHESS_CTX,
      "/ChessSet/Black/Pawns/Pawn",
    );
    expect(resolved).toBe(rep);
  });

  it("falls back to the viewer node when the context belongs to another path", () => {
    const loadedGroup = new THREE.Group();
    const rep = new THREE.Group();
    rep.name = "/ChessSet/Black/Pawns/__proto_0";
    loadedGroup.add(rep);
    const fallback = new THREE.Group();

    const resolved = resolveGizmoNodeForPrototype(
      fallback,
      loadedGroup,
      "/Other/Path",
      CHESS_CTX,
      "/ChessSet/Black/Pawns/Pawn",
    );
    expect(resolved).toBe(fallback);
  });

  it("returns null when the representative node is absent or the group is null", () => {
    const fallback = new THREE.Group();
    expect(
      resolveGizmoNodeForPrototype(
        fallback,
        new THREE.Group(),
        "/ChessSet/Black/Pawns/Pawn",
        CHESS_CTX,
        "/ChessSet/Black/Pawns/Pawn",
      ),
    ).toBeNull();
    expect(
      resolveGizmoNodeForPrototype(
        fallback,
        null,
        "/ChessSet/Black/Pawns/Pawn",
        CHESS_CTX,
        "/ChessSet/Black/Pawns/Pawn",
      ),
    ).toBeNull();
  });
});
