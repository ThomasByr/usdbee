// Scene assembly (Phase 2, Task 4): a Rust render manifest -> a THREE.Group
// of Object3Ds named by prim path (exact selection sync), meshes with
// decoded geometry + converted materials, InstancedMeshes for prototype
// children, visibility flags honored. Pure builder: geometry/material
// fetchers and the texture loader are injected — the invoke wiring lives in
// renderState.svelte.ts, tests pass mocks. Fail-soft: a material the
// fetcher cannot resolve falls back to a plain MeshPhysicalMaterial; a
// geometry the fetcher cannot resolve skips the mesh but keeps the node's
// Object3D so selection and branch toggles still find it.
import * as THREE from "three";
import type { MaterialInfo, RenderNode } from "../stage/types";
import type { MtlxResolution, ResolvedMaterial } from "../materialx/resolve";
import { decodeGeometry, type DecodedGeometry } from "./geometryDecoder";
import { convertMaterial, isSharedMaterialTexture, type MaterialTextureLoader } from "./materialConverter";
import { applyMaterialSettings } from "./materialSettings";
import { requestShadowUpdate } from "../three/shadowMapUpdate";

export interface FallbackDependency {
  fallback_color?: string | null;
}

export type FallbackDependencies = Record<string, FallbackDependency>;

export interface SceneFetchers {
  getGeometry: (path: string, time?: number | null) => Promise<ArrayBuffer>;
  // Optional load-time prefill (Phase 2.5 Task 3): one batched backend call
  // per slice of GEOMETRY_BATCH_SIZE paths; a slot value is the geometry
  // frame bytes, null when that slot failed (fail-soft per path). Throws
  // when the whole batch command fails; the builder then falls back to the
  // per-path fetches, which stay the step-refetch path either way.
  getGeometryBatch?: (paths: string[], time?: number | null) => Promise<(ArrayBuffer | Uint8Array | null)[]>;
  // `path` is a `material:binding` target (a Material prim), which the
  // backend serializes directly; null = fetch failed, the builder falls
  // back to a plain material.
  getMaterial: (path: string) => Promise<MaterialInfo | null>;
  // Optional load-time prefill (Phase 2 Task 3), mirroring getGeometryBatch:
  // one batched backend call per slice of GEOMETRY_BATCH_SIZE binding paths;
  // a slot value is that binding's MaterialInfo, null when the slot failed
  // (fail-soft per path). Throws when the whole batch command fails; the
  // builder then falls back to getMaterial, which stays the single-binding
  // refetch path.
  getMaterialBatch?: (paths: string[]) => Promise<(MaterialInfo | null)[]>;
  // MaterialX resolution (materialx/resolve.ts), run on the bindings that
  // carry an `mtlx_source` document or an `embedded_mtlx` graph: one batched
  // call after the prefill, one per-binding call on the fallback path below.
  // Absent in tests that do not exercise MTLX, which then keep the backend's
  // gray materials.
  resolveMtlx?: (infos: MaterialInfo[]) => Promise<MtlxResolution>;
  // Playback pose (Task 2 of the pose-latency plan): ONE invoke returns the
  // delta manifest plus its animated-geometry slots, already decoded and
  // keyed by path in slot order. Playback only — loads and edit refreshes
  // keep getGeometryBatch (their path set differs).
  getAnimatedPose?: (time: number) => Promise<AnimatedPose>;
  // Playback prefetch (round 4): the RAW batch payload for `times` in ONE
  // invoke. The prefetch buffer splits it into per-code frames and decodes one
  // frame per consumed pose, so no caller decodes all K at once. The backend
  // drops out-of-stage times, so a payload whose frame count differs from
  // `times` is a desync and throws at the split.
  getAnimatedPoseBatch?: (times: number[]) => Promise<ArrayBuffer>;
  loadTexture: MaterialTextureLoader;
  // Resolves once the scene may present its attached textures; the cached-UDIM
  // atlas attach awaits it like every other attach path. Absent: already presented.
  whenPresented?: () => Promise<void>;
}

export interface AnimatedPose {
  manifest: RenderNode[];
  prefetched: Map<string, ArrayBuffer | Uint8Array | null>;
}

// Bounded batch size: sequential batches keep the actor fed and memory flat
// (the brief's ruling), and 32 keeps one response comfortably inside the
// ~1 MB ipc::soft threshold per slot average.
export const GEOMETRY_BATCH_SIZE = 32;

// Managed "path -> fetch outcome" the builder allocates from load time:
// geometry frame bytes (a batch slot) or null (that slot failed).
type PrefetchedGeometry = Map<string, ArrayBuffer | Uint8Array | null>;

// The material twin, keyed by `material:binding` target instead of prim: one
// slot serves every prim bound to that material, and null marks a slot that
// failed (the per-binding fetch runs instead).
type PrefetchedMaterials = Map<string, ResolvedMaterial | null>;

// USD row-major row-vector matrices and three.js column-major column-vector
// matrices store the same 16 numbers in the same order (translation at
// indices 12-14), so fromArray is a direct copy. Exported for renderState's
// in-place time updates (Task 6).
export function applyTransform(object: THREE.Object3D, matrix: number[]): void {
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(matrix);
  object.matrixWorldNeedsUpdate = true;
}

// Exported for renderState's in-place geometry rebuilds (Task 6).
export function toBufferGeometry(buffer: ArrayBuffer | Uint8Array): THREE.BufferGeometry {
  const decoded = decodeGeometry(buffer);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(decoded.positions, 3));
  if (decoded.normals) geometry.setAttribute("normal", new THREE.BufferAttribute(decoded.normals, 3));
  if (decoded.uvs) geometry.setAttribute("uv", new THREE.BufferAttribute(decoded.uvs, 2));
  if (decoded.colors) geometry.setAttribute("color", new THREE.BufferAttribute(decoded.colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(decoded.indices, 1));
  return geometry;
}

// In-place update (steady-state playback): when a fetched frame's layout
// matches the live geometry, write the payload INTO the existing
// BufferAttributes (array mutation + needsUpdate) — no reallocation, no
// GPU buffer churn. Returns false when incompatible; the caller falls
// back to full recreation.
export function applyPackedGeometryInPlace(
  geometry: THREE.BufferGeometry,
  buffer: ArrayBuffer | Uint8Array,
): boolean {
  const decoded = decodeGeometry(buffer);
  if (!isLayoutCompatible(geometry, decoded)) return false;
  // Attributes are never interleaved here (toBufferGeometry builds plain
  // BufferAttributes); getAttribute's union type needs the cast.
  const attr = (name: string) => geometry.getAttribute(name) as THREE.BufferAttribute;
  const write = (attribute: THREE.BufferAttribute, array: Float32Array | Uint32Array) => {
    (attribute.array as typeof array).set(array);
    attribute.needsUpdate = true;
  };
  write(attr("position"), decoded.positions);
  if (decoded.normals) write(attr("normal"), decoded.normals);
  if (decoded.uvs) write(attr("uv"), decoded.uvs);
  if (decoded.colors) write(attr("color"), decoded.colors);
  write(geometry.getIndex()!, decoded.indices); // same counts, values may differ
  geometry.boundingBox = null; // stale bounds would mislead raycasts/framing
  geometry.computeBoundingSphere();
  return true;
}

// Compatible when vertex/index counts and the present attribute set match
// (positions always; normals/uv/colors may come and go). The decoder always
// yields Uint32 indices and toBufferGeometry always builds Uint32 index
// attributes, so the index type is constant by construction. Exported for
// tests.
export function isLayoutCompatible(geometry: THREE.BufferGeometry, decoded: DecodedGeometry): boolean {
  const position = geometry.getAttribute("position");
  if (
    !position ||
    position.itemSize !== 3 ||
    !(position.array instanceof Float32Array) ||
    position.count !== decoded.positions.length / 3
  )
    return false;
  const index = geometry.getIndex();
  if (!index || !(index.array instanceof Uint32Array) || index.count !== decoded.indices.length) return false;
  const optional: [string, Float32Array | null, number][] = [
    ["normal", decoded.normals, 3],
    ["uv", decoded.uvs, 2],
    ["color", decoded.colors, 3],
  ];
  for (const [name, array, itemSize] of optional) {
    const attribute = geometry.getAttribute(name);
    if (!array) {
      if (attribute) return false; // attribute disappeared from the payload
      continue;
    }
    if (!attribute || attribute.itemSize !== itemSize || attribute.count !== array.length / itemSize)
      return false;
  }
  return true;
}

async function fetchGeometry(
  node: RenderNode,
  fetchers: SceneFetchers,
  time?: number | null,
  prefetched: PrefetchedGeometry = new Map(),
): Promise<THREE.BufferGeometry | null> {
  const prefill = prefetched.get(node.path);
  if (prefill !== undefined) {
    prefetched.delete(node.path);
    if (prefill === null) return null; // failed batch slot; already warn-free
    try {
      return toBufferGeometry(prefill);
    } catch (e) {
      console.warn(`usdbee: skipping geometry at ${node.path}:`, e);
      return null;
    }
  }
  try {
    return toBufferGeometry(await fetchers.getGeometry(node.path, time));
  } catch (e) {
    console.warn(`usdbee: skipping geometry at ${node.path}:`, e);
    return null;
  }
}

// Distinct walk-order paths the builder prefetches in bounded sequential
// batches before building nodes: geometry keys by prim path, materials by
// `material:binding` target (null = nothing to fetch for this node).
function uniquePaths(manifest: RenderNode[], pick: (node: RenderNode) => string | null): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const walk = (nodes: RenderNode[]) => {
    for (const node of nodes) {
      const path = pick(node);
      if (path !== null && !seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
      walk(node.children);
    }
  };
  walk(manifest);
  return paths;
}

async function preloadGeometry(
  manifest: RenderNode[],
  fetchers: SceneFetchers,
  time?: number | null,
  onProgress?: BuildProgress,
): Promise<PrefetchedGeometry> {
  const prefetched: PrefetchedGeometry = new Map();
  const paths = uniquePaths(manifest, (node) => (node.has_geometry ? node.path : null));
  const getGeometryBatch = fetchers.getGeometryBatch;
  if (!getGeometryBatch) return prefetched;
  for (let start = 0; start < paths.length; start += GEOMETRY_BATCH_SIZE) {
    const slice = paths.slice(start, start + GEOMETRY_BATCH_SIZE);
    try {
      const slots = await getGeometryBatch(slice, time);
      slice.forEach((path, slot) => prefetched.set(path, slots[slot] ?? null));
      reportSliceProgress(onProgress, "Loading Geometry", start, slice.length, paths.length, 55, 25);
    } catch (e) {
      // Whole batch failed: leave unfetched so the per-path fetches still
      // run fail-soft inside buildNode.
      console.warn("usdbee: geometry batch failed; fetching per path:", e);
      break;
    }
  }
  return prefetched;
}

// The MaterialX answer for the prefilled bindings that carry a document source
// or an embedded graph. One call for the whole slice, fail-soft: a throwing
// resolver leaves the backend's materials in place.
async function resolveMaterials(prefetched: PrefetchedMaterials, fetchers: SceneFetchers): Promise<void> {
  const resolveMtlx = fetchers.resolveMtlx;
  if (!resolveMtlx) return;
  // A binding with neither a MaterialX source nor an embedded graph needs no
  // call and no parse. Embedded payloads carry no path, so the resolver's
  // document prewarm skips them.
  const sourced: [string, MaterialInfo][] = [];
  for (const [path, info] of prefetched) {
    if (info?.mtlx_source || info?.embedded_mtlx) sourced.push([path, info]);
  }
  if (sourced.length === 0) return;
  try {
    const { resolved } = await resolveMtlx(sourced.map(([, info]) => info));
    sourced.forEach(([path, original], slot) => prefetched.set(path, resolved[slot] ?? original));
  } catch (e) {
    console.warn("usdbee: MaterialX resolution failed; keeping the backend materials:", e);
  }
}

export async function preloadMaterials(
  manifest: RenderNode[],
  fetchers: SceneFetchers,
  onProgress?: BuildProgress,
): Promise<PrefetchedMaterials> {
  const prefetched: PrefetchedMaterials = new Map();
  const getMaterialBatch = fetchers.getMaterialBatch;
  if (!getMaterialBatch) return prefetched;
  // One lookup per DISTINCT binding: get_material_data resolves a Material
  // prim directly, so every prim sharing a binding shares one answer. Prims
  // without a binding are skipped entirely — the backend's answer for them
  // is the surface-less fallback fetchMaterial builds locally.
  const paths = uniquePaths(manifest, (node) => (node.has_geometry ? node.material : null));
  for (let start = 0; start < paths.length; start += GEOMETRY_BATCH_SIZE) {
    const slice = paths.slice(start, start + GEOMETRY_BATCH_SIZE);
    try {
      const slots = await getMaterialBatch(slice);
      slice.forEach((path, slot) => prefetched.set(path, slots[slot] ?? null));
      reportSliceProgress(onProgress, "Loading Materials", start, slice.length, paths.length, 80, 10);
    } catch (e) {
      // Whole batch failed: leave unfetched so the per-binding fetches still
      // run fail-soft inside fetchMaterial.
      console.warn("usdbee: material batch failed; fetching per binding:", e);
      break;
    }
  }
  await resolveMaterials(prefetched, fetchers);
  return prefetched;
}

function fallbackColorFor(info: MaterialInfo, dependencies: FallbackDependencies): string | null {
  const entries = Object.entries(dependencies).filter((entry) => entry[1].fallback_color);
  const materialName = info.name.toLowerCase();
  const stem = (path: string) => (path.split(/[\\/]/).pop() ?? "").split(".")[0]?.toLowerCase() ?? "";
  const match = entries.find(([path]) => {
    const dependencyStem = stem(path);
    return (
      dependencyStem !== "" &&
      (materialName.includes(dependencyStem) ||
        (info.surface?.textures ?? []).some((texture) => stem(texture.file_path) === dependencyStem))
    );
  });
  return match?.[1].fallback_color ?? null;
}

interface NodeMaterial {
  material: THREE.MeshPhysicalMaterial;
  info: MaterialInfo;
}

interface AppliedMaterial {
  binding: string | null;
  info: MaterialInfo;
  doubleSided: boolean;
  vertexColors: boolean;
}

async function resolveNodeMaterial(
  node: RenderNode,
  fetchers: SceneFetchers,
  prefetched: PrefetchedMaterials,
): Promise<MaterialInfo> {
  // An unbound prim needs no round trip: the backend answers exactly this
  // surface-less fallback for it.
  const binding = node.material;
  let info: ResolvedMaterial | null = null;
  if (binding !== null) {
    // Shared by every prim bound to this material, so the prefill is read,
    // never consumed; a null slot falls through to the per-binding fetch,
    // which stays fail-soft. The preload already resolved its infos.
    const prefill = prefetched.get(binding);
    info = prefill === undefined || prefill === null ? null : prefill;
    if (info === null) {
      info = await fetchers.getMaterial(binding).catch(() => null);
      // A PointInstancer prototype root can carry a binding that only
      // resolves on the prototype stage; the backend still resolves the
      // node's own path, so retry once there before the local fallback.
      if (info === null) info = await fetchers.getMaterial(node.path).catch(() => null);
      // The batch never saw this binding, so this path owns its MaterialX
      // resolution too — otherwise it renders gray where the prefill does not.
      if (info) info = await resolveMaterialInfo(info, fetchers);
    }
  }
  return info ?? { name: node.name, surface: null };
}

function materialFromInfo(
  info: MaterialInfo,
  dependencies: FallbackDependencies,
  fetchers: SceneFetchers,
): THREE.MeshPhysicalMaterial {
  return convertMaterial(
    info,
    fallbackColorFor(info, dependencies),
    fetchers.loadTexture,
    applyMaterialSettings,
    fetchers.whenPresented,
  );
}

async function fetchMaterial(
  node: RenderNode,
  fetchers: SceneFetchers,
  dependencies: FallbackDependencies,
  prefetched: PrefetchedMaterials = new Map(),
): Promise<NodeMaterial> {
  const info = await resolveNodeMaterial(node, fetchers, prefetched);
  return { material: materialFromInfo(info, dependencies, fetchers), info };
}

// In-place material refresh for non-structural edits (variant switches):
// each drawable keeps the material it applied at build/last refresh, so an
// unchanged binding + resolved payload is skipped without rebuilding. Old
// materials are disposed only after the replacement is assigned; the shared
// decoded texture cache stays alive.
export async function refreshMaterials(
  nodes: RenderNode[],
  fetchers: SceneFetchers,
  dependencies: FallbackDependencies,
  byPath: Map<string, THREE.Object3D>,
  isStale: () => boolean,
): Promise<void> {
  const prefetched = await preloadMaterials(nodes, fetchers);
  if (isStale()) return;
  const walk = async (entries: RenderNode[]): Promise<void> => {
    for (const node of entries) {
      if (isStale()) return;
      if (node.has_geometry) {
        const drawable = byPath.get(node.path);
        const isPoints = drawable !== undefined && (drawable as THREE.Points).isPoints === true;
        const isMesh =
          drawable !== undefined &&
          ((drawable as THREE.Mesh).isMesh === true ||
            (drawable as THREE.InstancedMesh).isInstancedMesh === true);
        if (drawable !== undefined && (isPoints || isMesh)) {
          const info = await resolveNodeMaterial(node, fetchers, prefetched);
          if (isStale()) return;
          const applied = drawable.userData.appliedMaterial as AppliedMaterial | undefined;
          const points = isPoints ? (drawable as THREE.Points) : null;
          const mesh = isPoints ? null : (drawable as THREE.Mesh);
          const geometry = (points ?? mesh)!.geometry;
          const vertexColors = isPoints
            ? geometry.getAttribute("color") != null
            : node.material === null && geometry.getAttribute("color") != null;
          const unchanged =
            applied !== undefined &&
            applied.binding === node.material &&
            applied.doubleSided === node.double_sided &&
            applied.vertexColors === vertexColors &&
            JSON.stringify(applied.info) === JSON.stringify(info);
          if (!unchanged) {
            if (points) {
              const temp = materialFromInfo(info, dependencies, fetchers);
              const material = points.material as THREE.PointsMaterial;
              material.vertexColors = vertexColors;
              material.color.set(vertexColors ? 0xffffff : temp.color);
              material.needsUpdate = true;
              disposeMaterial(temp);
            } else {
              const material = materialFromInfo(info, dependencies, fetchers);
              material.side = node.double_sided ? THREE.DoubleSide : THREE.FrontSide;
              material.vertexColors = vertexColors;
              applyMaterialSettings(material);
              if (isStale()) {
                disposeMaterial(material);
                return;
              }
              const old = mesh!.material;
              mesh!.material = material;
              for (const oldMaterial of Array.isArray(old) ? old : [old]) {
                if (oldMaterial) disposeMaterial(oldMaterial);
              }
            }
            // An in-place material swap changes the frame without moving a caster.
            requestShadowUpdate();
            drawable.userData.appliedMaterial = {
              binding: node.material,
              info,
              doubleSided: node.double_sided,
              vertexColors,
            } satisfies AppliedMaterial;
          }
        }
      }
      await walk(node.children);
    }
  };
  await walk(nodes);
}

// The per-binding MaterialX answer for one info; a throwing resolver keeps the
// backend's material.
async function resolveMaterialInfo(info: MaterialInfo, fetchers: SceneFetchers): Promise<ResolvedMaterial> {
  const resolveMtlx = fetchers.resolveMtlx;
  if (!resolveMtlx || (!info.mtlx_source && !info.embedded_mtlx)) return info;
  try {
    const { resolved } = await resolveMtlx([info]);
    return resolved[0] ?? info;
  } catch (e) {
    console.warn(`usdbee: keeping ${info.name} unresolved:`, e);
    return info;
  }
}

// Per-instance drawing below an instanced prototype root: `instances` are
// the synthetic prototype node's row-major matrices, `transform` the
// accumulated subtree transform from the node holding them to the child
// being built (instance matrix x accumulated transform per geometry child).
// Exported for renderState's in-place time updates, which thread the same
// context through the manifest walk.
export interface InstanceContext {
  instances: number[][];
  transform: THREE.Matrix4;
}

async function buildNode(
  node: RenderNode,
  fetchers: SceneFetchers,
  dependencies: FallbackDependencies,
  time?: number | null,
  instancing: InstanceContext | null = null,
  prefetched: PrefetchedGeometry = new Map(),
  prefetchedMaterials: PrefetchedMaterials = new Map(),
): Promise<THREE.Object3D> {
  const object = new THREE.Group();
  object.name = node.path;
  object.userData.usdStructure = {
    typeName: node.type_name,
    hasGeometry: node.has_geometry,
    instances: node.instances.length,
  };
  applyTransform(object, node.transform);

  const local = new THREE.Matrix4().fromArray(node.transform);
  // Matrices for this node's own geometry when it draws per instance.
  let own: THREE.Matrix4[] | null = null;
  // The instancing context handed to children: the synthetic prototype
  // root's transform is already folded into its instance matrices, so the
  // subtree starts at the identity; a descendant folds its own transform
  // into the accumulated one and sits at the origin.
  let childContext: InstanceContext | null = null;
  if (node.instances.length > 0) {
    own = node.instances.map((instance) => new THREE.Matrix4().fromArray(instance));
    childContext = { instances: node.instances, transform: new THREE.Matrix4() };
  } else if (instancing) {
    const context = {
      instances: instancing.instances,
      transform: instancing.transform.clone().multiply(local),
    };
    childContext = context;
    own = context.instances.map((instance) =>
      new THREE.Matrix4().fromArray(instance).multiply(context.transform),
    );
    object.matrix.identity();
  }
  object.visible = node.visible;

  if (node.has_geometry) {
    const geometry = await fetchGeometry(node, fetchers, time, prefetched);
    if (geometry) {
      if (node.type_name === "Points") {
        // Point clouds: a size-based PointsMaterial colored by the vertex
        // colors when present, else the bound material's diffuse/fallback
        // color.
        const { material, info } = await fetchMaterial(node, fetchers, dependencies, prefetchedMaterials);
        const vertexColors = geometry.getAttribute("color") != null;
        const color = vertexColors ? 0xffffff : material.color;
        const points = new THREE.Points(
          geometry,
          new THREE.PointsMaterial({
            size: 0.1,
            sizeAttenuation: true,
            vertexColors,
            color,
          }),
        );
        points.name = node.path;
        points.userData.appliedMaterial = {
          binding: node.material,
          info,
          doubleSided: node.double_sided,
          vertexColors,
        } satisfies AppliedMaterial;
        // The fetched material is only used for its color here; Material
        // dispose() does not cascade to textures, so drop those too.
        disposeMaterial(material);
        object.add(points);
      } else {
        const { material, info } = await fetchMaterial(node, fetchers, dependencies, prefetchedMaterials);
        // Each node gets its own material (convertMaterial builds one per
        // call), so the side is per-prim even on a shared binding.
        material.side = node.double_sided ? THREE.DoubleSide : THREE.FrontSide;
        // displayColor primvars arrive as a per-vertex "color" attribute;
        // three.js reads them only when the material opts in. A bound
        // material wins over displayColor, which stays off there (a bound
        // diffuse map would not be untinted anyway, and a constant diffuse
        // color would multiply with the vertex colors).
        const vertexColors = node.material === null && geometry.getAttribute("color") != null;
        if (vertexColors) material.vertexColors = true;
        let mesh: THREE.Mesh | THREE.InstancedMesh;
        if (own) {
          const instanced = new THREE.InstancedMesh(geometry, material, own.length);
          own.forEach((matrix, i) => {
            instanced.setMatrixAt(i, matrix);
          });
          instanced.instanceMatrix.needsUpdate = true;
          mesh = instanced;
        } else {
          mesh = new THREE.Mesh(geometry, material);
        }
        mesh.name = node.path;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.appliedMaterial = {
          binding: node.material,
          info,
          doubleSided: node.double_sided,
          vertexColors,
        } satisfies AppliedMaterial;
        object.add(mesh);
      }
    }
  }

  for (const child of node.children) {
    object.add(
      await buildNode(child, fetchers, dependencies, time, childContext, prefetched, prefetchedMaterials),
    );
  }
  return object;
}

// Load-time progress for the loading bar: the caller owns the scale (the
// Rust stream ends at 45 %, scene-ready clears it), the builder reports the
// stages only it can see.
export type BuildProgress = (stage: string, percent: number) => void;

// One report per batch slice, spread over the stage's [base, base + span]
// band so a long build advances instead of parking.
function reportSliceProgress(
  onProgress: BuildProgress | undefined,
  label: string,
  start: number,
  count: number,
  total: number,
  base: number,
  span: number,
): void {
  if (!onProgress) return;
  const done = Math.min(start + count, total);
  onProgress(`${label} ${done}/${total}`, base + Math.round((done / total) * span));
}

export async function buildScene(
  manifest: RenderNode[],
  fetchers: SceneFetchers,
  dependencies: FallbackDependencies = {},
  time?: number | null,
  onProgress?: BuildProgress,
): Promise<THREE.Group> {
  const prefetched = await preloadGeometry(manifest, fetchers, time, onProgress);
  const prefetchedMaterials = await preloadMaterials(manifest, fetchers, onProgress);
  onProgress?.("Assembling Scene", 95);
  const root = new THREE.Group();
  for (const node of manifest) {
    root.add(await buildNode(node, fetchers, dependencies, time, null, prefetched, prefetchedMaterials));
  }
  return root;
}

function disposeMaterial(material: THREE.Material): void {
  // Late async texture attaches observe this flag and drop their clone.
  material.userData.disposed = true;
  for (const value of Object.values(material)) {
    if (value instanceof THREE.Texture && !isSharedMaterialTexture(value)) value.dispose();
  }
  const atlas = material.userData?.udimAtlas;
  if (atlas instanceof THREE.Texture && !isSharedMaterialTexture(atlas)) atlas.dispose();
  material.dispose();
}

// Disposes a scene built by buildScene (geometry, materials, instanced
// buffers) so a reload can drop the previous render objects.
export function disposeScene(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh & { isPoints?: boolean };
    if (mesh.isMesh || (mesh as THREE.InstancedMesh).isInstancedMesh || mesh.isPoints) {
      mesh.geometry?.dispose();
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) if (material) disposeMaterial(material);
    }
  });
  root.clear();
}
