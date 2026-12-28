// Loader pick by extension: EXR holds float data that the image path cannot
// read, so it goes through three's DataTextureLoader-based EXRLoader. Both
// loaders return their texture synchronously (EXR decodes into it later); the
// promise the cache hands out settles on their onLoad, so a slow decode is
// ordinary async here.
//
// KTX2 is the one loader that returns nothing: it hands the transcoded
// (compressed) texture to onLoad only, so loadTexture gives the cache a
// placeholder that the callback fills in place.
import * as THREE from "three";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";

// One instance per loader: both are stateless between loads.
const imageLoader = new THREE.TextureLoader();
// Material EXRs use the Rust decoder (loadRustExrTexture); this main-thread
// loader stays for dome/environment EXRs routed through pickTextureLoader.
const exrLoader = new EXRLoader();
// shortcut: only GPU-native ktx2 loads here (uncompressed, ETC2/BC/ASTC
// containers); basis/UASTC/ETC1S needs the vendored transcoder's WASM worker,
// which yields no texture in this webview and fail-softs to the authored
// constant (verified 2026-11-14), upgrade when a basis-compressed asset must
// render — investigate the Worker/WASM path first
const ktx2Loader = new KTX2Loader();

// The transcoder is vendored from the installed three dependency into
// static/basis/ (an npm package ships no static assets of its own), which
// Vite serves static/ at /basis/ in dev and copies it into the build output.
ktx2Loader.setTranscoderPath("/basis/");

export const EXR_FRAME_HEADER_BYTES = 12;

export type ExrFrameDecoder = (filePath: string, maxSize: number) => Promise<ArrayBuffer>;

export function isExrPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".exr");
}

export function isKtx2Path(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".ktx2");
}

// shortcut: .hdr/RGBE stays unsupported (log-encoded, needs RGBELoader plus its
// own linear rule), add it when a fixture demands one
export function pickTextureLoader(filePath: string): THREE.TextureLoader | EXRLoader | KTX2Loader {
  if (isKtx2Path(filePath)) return ktx2Loader;
  return isExrPath(filePath) ? exrLoader : imageLoader;
}

// shortcut: detectSupport picks the transcode target formats from ONE
// renderer's WebGL extensions, so this loader follows that renderer's
// lifetime — call this again if RendererKit ever recreates its renderer.
export function configureTextureSupport(renderer: THREE.WebGLRenderer): void {
  ktx2Loader.detectSupport(renderer);
}

// The cache's shape: a texture object now, its decode signalled through
// onLoad/onError later.
export function loadTexture(
  filePath: string,
  url: string,
  onLoad: () => void,
  onError: () => void,
): THREE.Texture {
  const loader = pickTextureLoader(filePath);
  if (loader instanceof KTX2Loader) return loadKtx2(url, onLoad, onError);
  return loader.load(url, onLoad, undefined, onError);
}

// Rust frame: 12-byte LE header (width, height, channels=4) then RGBA16F samples.
// Returns a placeholder immediately; decode settles it through onLoad/onError.
export function loadRustExrTexture(
  filePath: string,
  maxSize: number,
  decode: ExrFrameDecoder,
  onLoad: () => void,
  onError: () => void,
): THREE.Texture {
  const placeholder = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  placeholder.magFilter = THREE.LinearFilter;
  placeholder.minFilter = THREE.LinearFilter;
  placeholder.flipY = false;
  placeholder.unpackAlignment = 1;

  const fail = () => onError();
  try {
    decode(filePath, maxSize).then((buffer) => {
      const frame = parseExrFrame(buffer);
      if (!frame) {
        fail();
        return;
      }
      placeholder.image = frame;
      placeholder.needsUpdate = true;
      onLoad();
    }, fail);
  } catch {
    fail();
  }
  return placeholder;
}

function parseExrFrame(buffer: ArrayBuffer): { data: Uint16Array; width: number; height: number } | null {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < EXR_FRAME_HEADER_BYTES) return null;
  const view = new DataView(buffer);
  const width = view.getUint32(0, true);
  const height = view.getUint32(4, true);
  const channels = view.getUint32(8, true);
  if (channels !== 4 || width === 0 || height === 0) return null;
  const samples = width * height * channels;
  if (buffer.byteLength !== EXR_FRAME_HEADER_BYTES + samples * 2) return null;
  return {
    data: new Uint16Array(buffer, EXR_FRAME_HEADER_BYTES, samples),
    width,
    height,
  };
}

// KTX2Loader.load() returns nothing, but the cache needs the object at call
// time (it clones only after the decode settles), so the transcoded texture is
// copied onto a placeholder — the late-fill shape the EXR path already has for
// its format/type.
// shortcut: only a 2D ktx2 fits the placeholder; a cube or array ktx2
// transcodes into subclasses (CompressedCubeTexture/CompressedArrayTexture)
// whose flags a copy cannot carry, upgrade when one ships as ktx2
function loadKtx2(url: string, onLoad: () => void, onError: () => void): THREE.Texture {
  const placeholder = new THREE.CompressedTexture([], 1, 1);
  ktx2Loader.load(
    url,
    (texture) => {
      placeholder.copy(texture);
      onLoad();
    },
    undefined,
    onError,
  );
  return placeholder;
}
