// Pacer tests use a manual frame queue so no real timers are involved.
import { describe, expect, it } from "vitest";
import {
  TEXTURE_UPLOAD_BUDGET_BYTES,
  createTextureUploadPacer,
  textureUploadBytes,
} from "./textureUploadPacer";
import {
  CompressedTexture,
  FloatType,
  RedFormat,
  RGBAFormat,
  RGFormat,
  HalfFloatType,
  UnsignedByteType,
} from "three";
import type { CompressedPixelFormat } from "three";

const compressedFormat = RGBAFormat as unknown as CompressedPixelFormat;

const MiB = 1024 * 1024;

function manualFrames() {
  const queue: (() => void)[] = [];
  const requestFrame = (cb: () => void) => {
    queue.push(cb);
  };
  const next = () => {
    const cb = queue.shift();
    if (!cb) throw new Error("no frame scheduled");
    cb();
  };
  return { requestFrame, next, pending: () => queue.length };
}

describe("TEXTURE_UPLOAD_BUDGET_BYTES", () => {
  it("is 32 MiB", () => {
    expect(TEXTURE_UPLOAD_BUDGET_BYTES).toBe(32 * MiB);
  });
});

describe("textureUploadBytes", () => {
  const tex = (opts: Record<string, unknown>) => opts as unknown as Parameters<typeof textureUploadBytes>[0];

  it("RGBA8 2048² = 16 MiB", () => {
    expect(
      textureUploadBytes(tex({ width: 2048, height: 2048, format: RGBAFormat, type: UnsignedByteType })),
    ).toBe(16 * MiB);
  });

  it("RGBA16F 2048² = 32 MiB", () => {
    expect(
      textureUploadBytes(tex({ width: 2048, height: 2048, format: RGBAFormat, type: HalfFloatType })),
    ).toBe(32 * MiB);
  });

  it("Red8 2048² = 4 MiB", () => {
    expect(
      textureUploadBytes(tex({ width: 2048, height: 2048, format: RedFormat, type: UnsignedByteType })),
    ).toBe(4 * MiB);
  });

  it("missing dims fall back to data length, min 1", () => {
    expect(textureUploadBytes(tex({ image: { data: { length: 4096 } } }))).toBe(4096);
    expect(textureUploadBytes(tex({}))).toBe(1);
  });

  it("sums finite positive compressed mipmap byte lengths", () => {
    const texture = new CompressedTexture(
      [
        { data: new Uint8Array(128), width: 8, height: 8 },
        { data: new Uint8Array(32), width: 4, height: 4 },
      ],
      8,
      8,
      compressedFormat,
      UnsignedByteType,
    );
    expect(textureUploadBytes(texture)).toBe(160);
  });

  it("compressed texture with empty mipmaps falls back to 1", () => {
    const texture = new CompressedTexture([], 8, 8, compressedFormat, UnsignedByteType);
    expect(textureUploadBytes(texture)).toBe(1);
  });

  it("RG8 2048² = 8 MiB", () => {
    expect(
      textureUploadBytes(tex({ width: 2048, height: 2048, format: RGFormat, type: UnsignedByteType })),
    ).toBe(8 * MiB);
  });

  it("RGBA32F 1024² = 16 MiB", () => {
    expect(textureUploadBytes(tex({ width: 1024, height: 1024, format: RGBAFormat, type: FloatType }))).toBe(
      16 * MiB,
    );
  });

  it.each([0, -1, NaN, Infinity])("invalid dim %s falls back to data length, min 1", (bad) => {
    expect(textureUploadBytes(tex({ width: bad, height: 8, image: { data: { length: 128 } } }))).toBe(128);
    expect(textureUploadBytes(tex({ width: 8, height: bad, image: { data: { length: 128 } } }))).toBe(128);
    expect(textureUploadBytes(tex({ width: bad, height: bad }))).toBe(1);
  });
});

describe("createTextureUploadPacer", () => {
  it("does not resolve before a frame runs", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ requestFrame: frames.requestFrame });
    let resolved = false;
    void pacer.wait(10).then(() => (resolved = true));
    await Promise.resolve();
    expect(resolved).toBe(false);
    frames.next();
    await Promise.resolve();
    expect(resolved).toBe(true);
  });

  it("resolves items that fit the budget together in FIFO order", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ budgetBytes: 100, requestFrame: frames.requestFrame });
    const order: number[] = [];
    void pacer.wait(30).then(() => order.push(1));
    void pacer.wait(40).then(() => order.push(2));
    void pacer.wait(50).then(() => order.push(3));
    frames.next();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
    frames.next();
    await Promise.resolve();
    expect(order).toEqual([1, 2, 3]);
  });

  it("runs an oversized item alone and schedules another frame", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ budgetBytes: 100, requestFrame: frames.requestFrame });
    const order: number[] = [];
    void pacer.wait(150).then(() => order.push(1));
    void pacer.wait(10).then(() => order.push(2));
    frames.next();
    await Promise.resolve();
    expect(order).toEqual([1]);
    expect(frames.pending()).toBe(1);
    frames.next();
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
  });

  it("schedules no extra frame once the queue empties", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ budgetBytes: 100, requestFrame: frames.requestFrame });
    void pacer.wait(10);
    expect(frames.pending()).toBe(1);
    frames.next();
    await Promise.resolve();
    expect(frames.pending()).toBe(0);
  });

  it("uses the 32 MiB default budget", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ requestFrame: frames.requestFrame });
    const order: number[] = [];
    void pacer.wait(16 * MiB).then(() => order.push(1));
    void pacer.wait(16 * MiB).then(() => order.push(2));
    frames.next();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
  });

  it("normalizes NaN cost to zero", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ budgetBytes: 100, requestFrame: frames.requestFrame });
    const order: number[] = [];
    void pacer.wait(NaN).then(() => order.push(1));
    void pacer.wait(60).then(() => order.push(2));
    void pacer.wait(60).then(() => order.push(3));
    frames.next();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
    frames.next();
    await Promise.resolve();
    expect(order).toEqual([1, 2, 3]);
  });

  it("normalizes negative cost to zero", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ budgetBytes: 100, requestFrame: frames.requestFrame });
    const order: number[] = [];
    void pacer.wait(-50).then(() => order.push(1));
    void pacer.wait(60).then(() => order.push(2));
    void pacer.wait(60).then(() => order.push(3));
    frames.next();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
    frames.next();
    await Promise.resolve();
    expect(order).toEqual([1, 2, 3]);
  });

  it("zero cost still waits for a frame and consumes no budget", async () => {
    const frames = manualFrames();
    const pacer = createTextureUploadPacer({ budgetBytes: 100, requestFrame: frames.requestFrame });
    const order: number[] = [];
    void pacer.wait(0).then(() => order.push(1));
    void pacer.wait(100).then(() => order.push(2));
    void pacer.wait(1).then(() => order.push(3));
    await Promise.resolve();
    expect(order).toEqual([]);
    frames.next();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([1, 2]);
    frames.next();
    await Promise.resolve();
    expect(order).toEqual([1, 2, 3]);
  });
});
