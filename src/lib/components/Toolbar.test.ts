// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyFov,
  resetFov,
  saveFov,
  syncVariantModalOpen,
  toggleDamping,
  toggleVariantModalOpen,
} from "#lib/state/cameraPreferences.js";

function cameraViewer() {
  return {
    fov: 75,
    enableDamping: true,
    camera: { fov: 75, updateProjectionMatrix: vi.fn() },
    controls: { enableDamping: true },
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("cameraPreferences", () => {
  it("applies, saves and resets the FOV", () => {
    const viewer = cameraViewer();
    applyFov(viewer, 90);
    expect(viewer.fov).toBe(90);
    expect(viewer.camera.fov).toBe(90);
    expect(viewer.camera.updateProjectionMatrix).toHaveBeenCalledTimes(1);

    saveFov(viewer);
    expect(localStorage.getItem("cameraFov")).toBe("90");

    resetFov(viewer);
    expect(viewer.fov).toBe(75);
    expect(viewer.camera.fov).toBe(75);
    expect(localStorage.getItem("cameraFov")).toBe("75");
  });

  it("toggles damping on the viewer, controls and storage", () => {
    const viewer = cameraViewer();
    toggleDamping(viewer);
    expect(viewer.enableDamping).toBe(false);
    expect(viewer.controls.enableDamping).toBe(false);
    expect(localStorage.getItem("cameraDamping")).toBe("false");

    toggleDamping(viewer);
    expect(viewer.enableDamping).toBe(true);
    expect(viewer.controls.enableDamping).toBe(true);
    expect(localStorage.getItem("cameraDamping")).toBe("true");
  });

  it("toggles the variant modal open state", () => {
    expect(toggleVariantModalOpen(false)).toBe(true);
    expect(toggleVariantModalOpen(true)).toBe(false);
  });

  it("closes the variant modal when the inventory empties", () => {
    expect(syncVariantModalOpen(false, false, true)).toBe(false);
  });

  it("closes the variant modal when the toolbar becomes disabled", () => {
    expect(syncVariantModalOpen(true, true, true)).toBe(false);
  });

  it("keeps the variant modal open while the inventory exists and the toolbar is enabled", () => {
    expect(syncVariantModalOpen(true, false, true)).toBe(true);
  });

  it("does not open the variant modal when disabled", () => {
    expect(syncVariantModalOpen(true, true, false)).toBe(false);
    expect(syncVariantModalOpen(true, false, false)).toBe(false);
  });
});
