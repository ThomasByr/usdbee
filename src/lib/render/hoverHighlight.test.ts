import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { HOVER_TINT_HEX, HOVER_TINT_INTENSITY, createSurfaceTintApplier } from "./hoverHighlight.js";

function buildHoverScene() {
  const root = new THREE.Group();
  const standardMaterial = new THREE.MeshStandardMaterial({ emissive: 0x000000 });
  const emissiveMap = new THREE.Texture();
  standardMaterial.emissiveMap = emissiveMap;
  const standardMesh = new THREE.Mesh(new THREE.BoxGeometry(), standardMaterial);

  const nested = new THREE.Group();
  const materialA = new THREE.MeshStandardMaterial();
  const materialB = new THREE.MeshStandardMaterial();
  const originalArray = [materialA, materialB];
  const arrayMesh = new THREE.Mesh(new THREE.BoxGeometry(), originalArray);
  nested.add(arrayMesh);

  const basicMaterial = new THREE.MeshBasicMaterial({ color: 0x112233 });
  const basicMesh = new THREE.Mesh(new THREE.BoxGeometry(), basicMaterial);

  root.add(standardMesh);
  root.add(nested);
  root.add(basicMesh);

  const otherMaterial = new THREE.MeshStandardMaterial();
  const otherMesh = new THREE.Mesh(new THREE.BoxGeometry(), otherMaterial);
  return {
    root,
    standardMesh,
    standardMaterial,
    emissiveMap,
    nested,
    arrayMesh,
    originalArray,
    materialA,
    materialB,
    basicMesh,
    basicMaterial,
    otherMesh,
    otherMaterial,
  };
}

describe("hoverHighlight", () => {
  it("tints cloned nested and multi-material meshes without touching originals or siblings", () => {
    expect(HOVER_TINT_HEX).toBe(0xffb000);
    expect(HOVER_TINT_INTENSITY).toBe(0.45);
    const scene = buildHoverScene();
    const applier = createSurfaceTintApplier();

    expect(applier.apply(scene.root)).toBe(true);
    expect(applier.activeTarget()).toBe(scene.root);

    const standardClone = scene.standardMesh.material as THREE.MeshStandardMaterial;
    expect(standardClone).not.toBe(scene.standardMaterial);
    expect(standardClone).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(standardClone.emissive.getHex()).toBe(0xffb000);
    expect(standardClone.emissiveIntensity).toBe(0.45);
    expect(standardClone.emissiveMap).toBeNull();
    expect(scene.standardMaterial.emissive.getHex()).toBe(0);
    expect(scene.standardMaterial.emissiveMap).toBe(scene.emissiveMap);

    const arrayClone = scene.arrayMesh.material as THREE.Material[];
    expect(arrayClone).not.toBe(scene.originalArray);
    expect(arrayClone).toHaveLength(2);
    for (const [index, clone] of arrayClone.entries()) {
      expect(clone).not.toBe(scene.originalArray[index]);
      expect(clone).toBeInstanceOf(THREE.MeshStandardMaterial);
      expect((clone as THREE.MeshStandardMaterial).emissive.getHex()).toBe(0xffb000);
      expect((clone as THREE.MeshStandardMaterial).emissiveIntensity).toBe(0.45);
    }
    expect(scene.originalArray[0].emissive.getHex()).toBe(0);
    expect(scene.originalArray[1].emissive.getHex()).toBe(0);

    const basicClone = scene.basicMesh.material as THREE.MeshBasicMaterial;
    expect(basicClone).not.toBe(scene.basicMaterial);
    expect(basicClone).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(basicClone.color.getHex()).not.toBe(0x112233);
    expect(scene.basicMaterial.color.getHex()).toBe(0x112233);
    expect(scene.otherMesh.material).toBe(scene.otherMaterial);
  });

  it("is idempotent per target and restores originals before disposing clones on switch and clear", () => {
    const scene = buildHoverScene();
    const applier = createSurfaceTintApplier();

    expect(applier.apply(scene.root)).toBe(true);
    const firstStandard = scene.standardMesh.material as THREE.Material;
    const firstArray = scene.arrayMesh.material as THREE.Material[];
    const firstBasic = scene.basicMesh.material as THREE.Material;
    expect(applier.apply(scene.root)).toBe(false);
    expect(scene.standardMesh.material).toBe(firstStandard);
    expect(scene.arrayMesh.material).toBe(firstArray);
    expect(scene.basicMesh.material).toBe(firstBasic);

    const disposeSpies = [
      vi.spyOn(firstStandard, "dispose"),
      ...firstArray.map((material) => vi.spyOn(material, "dispose")),
      vi.spyOn(firstBasic, "dispose"),
    ];

    const otherRoot = new THREE.Group();
    const otherMesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    otherRoot.add(otherMesh);
    expect(applier.apply(otherRoot)).toBe(true);
    expect(applier.activeTarget()).toBe(otherRoot);
    expect(scene.standardMesh.material).toBe(scene.standardMaterial);
    expect(scene.arrayMesh.material).toBe(scene.originalArray);
    expect(scene.basicMesh.material).toBe(scene.basicMaterial);
    for (const spy of disposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    expect((otherMesh.material as THREE.MeshStandardMaterial).emissive.getHex()).toBe(0xffb000);

    const otherClone = otherMesh.material as THREE.MeshStandardMaterial;
    const otherDispose = vi.spyOn(otherClone, "dispose");
    expect(applier.clear()).toBe(true);
    expect(applier.activeTarget()).toBeNull();
    expect(otherMesh.material).not.toBe(otherClone);
    expect(otherDispose).toHaveBeenCalledTimes(1);
    expect(applier.clear()).toBe(false);
  });
});
