// Loader pick: EXR carries float data that the image path cannot read, and
// KTX2 is a container the image path cannot even parse.

import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import {
  EXR_FRAME_HEADER_BYTES,
  isExrPath,
  isKtx2Path,
  loadRustExrTexture,
  loadTexture,
  pickTextureLoader,
} from "./textureLoaders";

describe("pickTextureLoader", () => {
  it("routes exr paths to EXRLoader and image paths to TextureLoader", () => {
    expect(pickTextureLoader("/cache/tex/bump.exr")).toBeInstanceOf(EXRLoader);
    expect(pickTextureLoader("/cache/tex/BUMP.EXR")).toBeInstanceOf(EXRLoader);
    expect(pickTextureLoader("/cache/tex/albedo.png")).toBeInstanceOf(THREE.TextureLoader);
    expect(pickTextureLoader("/cache/tex/albedo.jpg")).toBeInstanceOf(THREE.TextureLoader);
  });

  it("routes ktx2 paths to KTX2Loader and leaves ktx1 to the image loader", () => {
    expect(pickTextureLoader("/cache/tex/albedo.ktx2")).toBeInstanceOf(KTX2Loader);
    expect(pickTextureLoader("/cache/tex/ALBEDO.KTX2")).toBeInstanceOf(KTX2Loader);
    // KTX1 is a different container KTX2Loader cannot read: it fails soft
    // through the image path instead of failing silently in the ktx2 one.
    expect(pickTextureLoader("/cache/tex/albedo.ktx")).toBeInstanceOf(THREE.TextureLoader);
  });

  it("does not mistake a longer name for an exr", () => {
    expect(isExrPath("/cache/tex/studio.exr.png")).toBe(false);
    expect(isExrPath("/cache/tex/studioexr")).toBe(false);
    expect(isExrPath("/cache/tex/studio.exr")).toBe(true);
  });

  it("does not mistake a longer name for a ktx2", () => {
    expect(isKtx2Path("/cache/tex/studio.ktx2.png")).toBe(false);
    expect(isKtx2Path("/cache/tex/studioktx2")).toBe(false);
    expect(isKtx2Path("/cache/tex/studio.ktx2")).toBe(true);
    expect(isKtx2Path("/cache/tex/studio.ktx")).toBe(false);
  });
});

describe("loadTexture", () => {
  it("fills the ktx2 placeholder from the loader callback", () => {
    // KTX2Loader.load() returns nothing; the texture arrives in onLoad only.
    const loader = pickTextureLoader("/cache/tex/albedo.ktx2") as KTX2Loader;
    const decode = vi.spyOn(loader, "load").mockImplementation(((
      _url: string,
      onLoad: (texture: THREE.Texture) => void,
    ) => {
      const transcoded = new THREE.CompressedTexture([], 8, 8);
      transcoded.colorSpace = THREE.SRGBColorSpace;
      onLoad(transcoded);
    }) as unknown as KTX2Loader["load"]);

    let loaded = false;
    const texture = loadTexture(
      "/cache/tex/albedo.ktx2",
      "blob:albedo",
      () => (loaded = true),
      () => {},
    );
    decode.mockRestore();

    expect(texture).toBeInstanceOf(THREE.CompressedTexture);
    expect(texture!.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(loaded).toBe(true);
  });

  it("routes a ktx2 failure to the cache's error callback", () => {
    const loader = pickTextureLoader("/cache/tex/albedo.ktx2") as KTX2Loader;
    const fail = vi.spyOn(loader, "load").mockImplementation(((
      _url: string,
      _onLoad: unknown,
      _progress: unknown,
      onError: () => void,
    ) => {
      onError();
    }) as unknown as KTX2Loader["load"]);

    let failed = false;
    loadTexture(
      "/cache/tex/albedo.ktx2",
      "blob:albedo",
      () => {},
      () => (failed = true),
    );
    fail.mockRestore();

    expect(failed).toBe(true);
  });
});

function exrFrame(width: number, height: number, channels = 4): ArrayBuffer {
  const samples = width * height * channels;
  const buffer = new ArrayBuffer(12 + samples * 2);
  const view = new DataView(buffer);
  view.setUint32(0, width, true);
  view.setUint32(4, height, true);
  view.setUint32(8, channels, true);
  const data = new Uint16Array(buffer, 12, samples);
  for (let i = 0; i < samples; i++) data[i] = i + 1;
  return buffer;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("loadRustExrTexture", () => {
  it("returns a placeholder and fills it from the decoded frame", async () => {
    const frame = deferred<ArrayBuffer>();
    const decode = vi.fn(() => frame.promise);
    const onLoad = vi.fn();
    const onError = vi.fn();

    const texture = loadRustExrTexture("/cache/tex/bump.exr", 2048, decode, onLoad, onError);

    expect(EXR_FRAME_HEADER_BYTES).toBe(12);
    expect(decode).toHaveBeenCalledWith("/cache/tex/bump.exr", 2048);
    expect(texture).toBeInstanceOf(THREE.DataTexture);
    expect(texture.colorSpace).toBe(THREE.NoColorSpace);
    expect(texture.format).toBe(THREE.RGBAFormat);
    expect(texture.type).toBe(THREE.HalfFloatType);
    expect(texture.magFilter).toBe(THREE.LinearFilter);
    expect(texture.minFilter).toBe(THREE.LinearFilter);
    expect(texture.flipY).toBe(false);
    expect(texture.unpackAlignment).toBe(1);
    const placeholder = texture.image as { width: number; height: number; data: Uint16Array };
    expect(placeholder.width).toBe(1);
    expect(placeholder.height).toBe(1);
    expect(placeholder.data.length).toBe(4);
    expect(onLoad).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    frame.resolve(exrFrame(2, 1));
    await new Promise((r) => setTimeout(r, 0));

    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    const image = texture.image as { width: number; height: number; data: Uint16Array };
    expect(image.width).toBe(2);
    expect(image.height).toBe(1);
    expect(image.data).toBeInstanceOf(Uint16Array);
    expect(Array.from(image.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(texture.format).toBe(THREE.RGBAFormat);
    expect(texture.type).toBe(THREE.HalfFloatType);
    expect(texture.magFilter).toBe(THREE.LinearFilter);
    expect(texture.minFilter).toBe(THREE.LinearFilter);
    expect(texture.flipY).toBe(false);
    expect(texture.unpackAlignment).toBe(1);
    expect(texture.version).toBe(1);
  });

  it.each([
    ["channels != 4", exrFrame(2, 1, 3)],
    ["short header", new ArrayBuffer(8)],
    ["wrong byte length", exrFrame(2, 1).slice(0, 24)],
    ["zero width", exrFrame(0, 1)],
    ["zero height", exrFrame(1, 0)],
  ])("calls onError only for %s", async (_name, buffer) => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    loadRustExrTexture("/cache/tex/bump.exr", 2048, () => Promise.resolve(buffer), onLoad, onError);
    await new Promise((r) => setTimeout(r, 0));
    expect(onLoad).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("calls onError only when decode rejects", async () => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    loadRustExrTexture("/cache/tex/bump.exr", 2048, () => Promise.reject(new Error("boom")), onLoad, onError);
    await new Promise((r) => setTimeout(r, 0));
    expect(onLoad).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("calls onError only when decode throws synchronously", () => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    const texture = loadRustExrTexture(
      "/cache/tex/bump.exr",
      2048,
      () => {
        throw new Error("boom");
      },
      onLoad,
      onError,
    );
    expect(texture).toBeInstanceOf(THREE.DataTexture);
    expect(onLoad).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
