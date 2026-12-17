// Per-frame byte budget for texture attachment: a frame uploads queued
// textures until the next one would exceed the budget. An oversized texture
// runs alone so the queue always drains.
import { FloatType, HalfFloatType, RedFormat, RGFormat, UnsignedByteType, type Texture } from "three";

export const TEXTURE_UPLOAD_BUDGET_BYTES = 32 * 1024 * 1024;

export function textureUploadBytes(texture: Texture): number {
  const channels = texture.format === RedFormat ? 1 : texture.format === RGFormat ? 2 : 4;
  const bytesPerChannel =
    texture.type === HalfFloatType
      ? 2
      : texture.type === FloatType
        ? 4
        : texture.type === UnsignedByteType
          ? 1
          : 1;
  const { width, height } = texture;
  if ((texture as { isCompressedTexture?: boolean }).isCompressedTexture) {
    const mipmaps = (texture as { mipmaps?: { data?: { byteLength?: number } }[] }).mipmaps ?? [];
    let total = 0;
    for (const mipmap of mipmaps) {
      const byteLength = mipmap?.data?.byteLength;
      if (typeof byteLength === "number" && Number.isFinite(byteLength) && byteLength > 0)
        total += byteLength;
    }
    if (total > 0) return total;
  } else if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    return width * height * channels * bytesPerChannel;
  }
  const data = (texture.image as { data?: { length?: number } } | undefined)?.data;
  return Math.max(1, data?.length ?? 1);
}

export type FrameRequester = (callback: () => void) => void;

const defaultRequestFrame: FrameRequester = (callback) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(callback);
  else setTimeout(callback, 16);
};

export interface TextureUploadPacerOptions {
  budgetBytes?: number;
  requestFrame?: FrameRequester;
}

export interface TextureUploadPacer {
  wait(costBytes: number): Promise<void>;
}

export function createTextureUploadPacer(options: TextureUploadPacerOptions = {}): TextureUploadPacer {
  const budgetBytes = options.budgetBytes ?? TEXTURE_UPLOAD_BUDGET_BYTES;
  const requestFrame = options.requestFrame ?? defaultRequestFrame;
  const queue: { cost: number; resolve: () => void }[] = [];
  let scheduled = false;

  const pump = () => {
    scheduled = false;
    let used = 0;
    while (queue.length > 0) {
      const next = queue[0];
      if (used !== 0 && used + next.cost > budgetBytes) break;
      queue.shift();
      used += next.cost;
      next.resolve();
    }
    if (queue.length > 0) schedule();
  };

  const schedule = () => {
    scheduled = true;
    requestFrame(pump);
  };

  return {
    wait(costBytes) {
      const cost = Number.isFinite(costBytes) && costBytes > 0 ? costBytes : 0;
      return new Promise<void>((resolve) => {
        queue.push({ cost, resolve });
        if (!scheduled) schedule();
      });
    },
  };
}

export const textureAttachPacer: TextureUploadPacer = createTextureUploadPacer();
