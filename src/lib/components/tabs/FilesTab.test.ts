import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { applyFallbackColor } from "#lib/render/fallbackColor.js";
import type { DependencyMap } from "#lib/state/loadOrchestrator.svelte.js";

function materialMesh(name: string, hex: string): { mesh: THREE.Mesh; material: THREE.MeshStandardMaterial } {
  const material = new THREE.MeshStandardMaterial({ name, color: hex });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
  return { mesh, material };
}

function dependenciesFor(path: string): DependencyMap {
  return {
    [path]: {
      path,
      resolved: false,
      size_bytes: null,
      fallback_color: null,
      error_msg: null,
    },
  };
}

describe("fallbackColor", () => {
  it("recolors only the material matching the missing texture's name", () => {
    const wood = materialMesh("wood_mat", "#112233");
    const red = materialMesh("red_mat", "#445566");
    const group = new THREE.Group();
    group.add(wood.mesh, red.mesh);
    const dependencies = dependenciesFor("textures/wood.png");

    applyFallbackColor(group, dependencies, "textures/wood.png", "#ff0000");

    expect(wood.material.color.getHexString()).toBe("ff0000");
    expect(red.material.color.getHexString()).toBe("445566");
    expect(dependencies["textures/wood.png"].fallback_color).toBe("#ff0000");
    expect(dependencies["textures/wood.png"].resolved).toBe(true);
  });

  it("ignores a missing texture path with an empty stem", () => {
    const wood = materialMesh("wood_mat", "#112233");
    const group = new THREE.Group();
    group.add(wood.mesh);
    const dependencies = dependenciesFor("textures/.png");

    applyFallbackColor(group, dependencies, "textures/.png", "#ff0000");

    expect(wood.material.color.getHexString()).toBe("112233");
    expect(dependencies["textures/.png"].fallback_color).toBe("#ff0000");
  });
});
