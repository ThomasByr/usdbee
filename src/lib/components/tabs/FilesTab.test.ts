// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";
import * as THREE from "three";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
import FilesTab from "./FilesTab.svelte";

const mockedInvoke = vi.mocked(invoke);
let instance: ReturnType<typeof mount> | null = null;

function materialMesh(name: string, hex: string): { mesh: THREE.Mesh; material: THREE.MeshStandardMaterial } {
  const material = new THREE.MeshStandardMaterial({ name, color: hex });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
  return { mesh, material };
}

async function flush(): Promise<void> {
  await tick();
  await Promise.resolve();
  await tick();
}

beforeEach(() => {
  mockedInvoke.mockReset();
  loadOrchestrator.rootFile = "/scene/main.usda";
  loadOrchestrator.filterText = "";
  loadOrchestrator.dependencies = {
    "textures/wood.png": {
      path: "textures/wood.png",
      resolved: false,
      size_bytes: null,
      fallback_color: null,
      error_msg: null,
    },
  };
});

afterEach(() => {
  if (instance) unmount(instance);
  instance = null;
  loadOrchestrator.dependencies = null;
  loadOrchestrator.rootFile = null;
});

describe("FilesTab fallback color", () => {
  it("recolors only the material matching the missing texture's name", async () => {
    const wood = materialMesh("wood_mat", "#112233");
    const red = materialMesh("red_mat", "#445566");
    const group = new THREE.Group();
    group.add(wood.mesh, red.mesh);

    instance = mount(FilesTab, {
      target: document.body,
      props: { viewer: { loadedGroup: group } as unknown as RendererKit },
    });

    const input = document.querySelector<HTMLInputElement>('.fallback-action input[type="color"]');
    expect(input).not.toBeNull();
    input!.value = "#ff0000";
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(wood.material.color.getHexString()).toBe("ff0000");
    expect(red.material.color.getHexString()).toBe("445566");
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(loadOrchestrator.dependencies?.["textures/wood.png"].fallback_color).toBe("#ff0000");
  });

  it("ignores a missing texture path with an empty stem", async () => {
    loadOrchestrator.dependencies = {
      "textures/.png": {
        path: "textures/.png",
        resolved: false,
        size_bytes: null,
        fallback_color: null,
        error_msg: null,
      },
    };
    const wood = materialMesh("wood_mat", "#112233");
    const group = new THREE.Group();
    group.add(wood.mesh);

    instance = mount(FilesTab, {
      target: document.body,
      props: { viewer: { loadedGroup: group } as unknown as RendererKit },
    });

    const input = document.querySelector<HTMLInputElement>('.fallback-action input[type="color"]');
    expect(input).not.toBeNull();
    input!.value = "#ff0000";
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(wood.material.color.getHexString()).toBe("112233");
    expect(loadOrchestrator.dependencies?.["textures/.png"].fallback_color).toBe("#ff0000");
  });
});
