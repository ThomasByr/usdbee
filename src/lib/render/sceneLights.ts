import * as THREE from "three";
import { untrack } from "svelte";
import { viewerSettings } from "#lib/state/viewerSettings.svelte.js";
import { isExrPath, pickTextureLoader } from "#lib/render/textureLoaders.js";
import { upAxisRotation } from "#lib/stage/upAxis.js";
import { requestShadowUpdate, SHADOW_BASE_BIAS } from "#lib/three/shadowMapUpdate.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
import type { LightInfo } from "#lib/stage/types.js";
import { usdLightIntensity, type LightUnits } from "#lib/render/lightUnits.js";
import { assetUrl } from "#lib/platform/assets.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import { shadowNormalBias } from "./graphicsSettings.js";

export function syncLightRig(viewer: RendererKit, lightAzimuth: number, lightElevation: number) {
  // Any rig change moves the light: the casters' shadows all shift.
  requestShadowUpdate();
  applyToneExposure(viewer);
  if (viewer.ambientLight) viewer.ambientLight.intensity = viewerSettings.ambientIntensity;
  if (viewer.dirLight) {
    viewer.dirLight.intensity = viewerSettings.dirIntensity;
    viewer.dirLight.castShadow = viewerSettings.shadowsEnabled;

    const phi = THREE.MathUtils.degToRad(lightAzimuth);
    const theta = THREE.MathUtils.degToRad(90 - lightElevation);

    const radius = viewer.sceneSize * 2.0; // Distance based on viewer.scene scale
    const x = radius * Math.sin(theta) * Math.sin(phi);
    const y = radius * Math.cos(theta);
    const z = radius * Math.sin(theta) * Math.cos(phi);

    viewer.dirLight.position.copy(viewer.sceneCenter).add(new THREE.Vector3(x, y, z));
    viewer.dirLight.target.position.copy(viewer.sceneCenter);
    viewer.dirLight.target.updateMatrixWorld();
  }
}

// ---- F4: stage lights ---------------------------------------------------

export interface SceneLightSettings {
  sceneLightScale: number;
  shadowsEnabled: boolean;
  shadowMapSize: number;
  shadowBiasScale: number;
  lightUnits?: LightUnits;
  // Missing/unknown keeps legacy scene behavior (no studio environment).
  lightingSource?: "auto" | "scene" | "studio";
}

// Spec R1: "auto" lights the stage from its own light prims as soon as it has
// one, "scene" never falls back to the rig, "studio" always keeps it.
// "auto" probes ENABLED lights only: an invisible prim emits nothing, so a
// stage whose only light is off falls back to the rig as a user expects.
// With no enabled dome, Auto keeps the studio environment as its fallback;
// explicit "scene" leaves the environment null, and an authored dome governs
// it instead.
export function sceneLightsActive(source: string, lights: LightInfo[]): boolean {
  if (source === "studio") return false;
  return source === "scene" || lights.some((light) => light.enabled);
}

// USD exposure is stops. Raw legacy mode leaves the authored intensity alone
// apart from that exposure; the caller applies the global artistic scale.
function lightIntensity(info: LightInfo): number {
  return info.intensity * 2 ** info.exposure;
}

// The scene branch never reaches syncLightRig, so the exposure write lives in
// one helper both lighting sources share: otherwise the slider goes inert and
// the exposure snaps back to the constructor's 1.0.
function applyToneExposure(viewer: RendererKit) {
  if (viewer.renderer) viewer.renderer.toneMappingExposure = viewerSettings.toneExposure;
}

// FALLBACK ONLY: a light whose world transform cannot be read sits on one
// anchor scaled by the scene and aims at the origin, where integrateScene
// re-centers the geometry. Every light that ships a transform is placed there.
function lightAnchor(viewer: RendererKit): THREE.Vector3 {
  return new THREE.Vector3(0.6, 0.9, 0.6).multiplyScalar(viewer.sceneSize);
}

type LightPose = { position: THREE.Vector3; forward: THREE.Vector3 };

// Where a light sits and which way it points, in viewer space. Row-major,
// row-vector convention — the same shape values.rs::world_transform produces —
// so the translation is the last row and row 2 is the local Z axis a USD light
// emits along (its negative Z).
// The stage group is stood upright and only then re-centred by integrateScene,
// so the pose takes the same up-axis rotation first; the scene center it is
// shifted by is already viewport-space (the box is measured after the rotation).
function lightPose(viewer: RendererKit, info: LightInfo): LightPose | null {
  const m = info.world_transform;
  if (!m || m.length !== 16) return null;
  const axis = new THREE.Vector3(1, 0, 0);
  const spin = upAxisRotation(stageState.stageInfo?.up_axis ?? "Y");
  const position = new THREE.Vector3(m[12] ?? 0, m[13] ?? 0, m[14] ?? 0)
    .applyAxisAngle(axis, spin)
    .sub(viewer.sceneCenter);
  const forward = new THREE.Vector3(-(m[8] ?? 0), -(m[9] ?? 0), -(m[10] ?? 0)).applyAxisAngle(axis, spin);
  // A degenerate axis names no direction: fail back to the anchor.
  if (forward.lengthSq() < 1e-12) return null;
  return { position, forward: forward.normalize() };
}

// Drops the dome texture; true when there was one. The environment itself is
// the caller's: explicit Scene leaves it null, Auto uses baseEnvironment when
// no dome is enabled, and clearSceneLights restores baseEnvironment.
function releaseDome(viewer: RendererKit): boolean {
  if (!viewer.sceneEnv) return false;
  viewer.sceneEnv.dispose();
  viewer.sceneEnv = null;
  viewer.sceneEnvPath = null;
  return true;
}

// Spec R1: explicit Scene keeps the environment to the authored dome or null.
// Auto uses the authored dome when present and otherwise falls back to the
// studio baseEnvironment; an untextured dome authors its own ambient fill, so
// it does not get the studio fallback either.
function setSceneEnvironment(viewer: RendererKit, texture: THREE.Texture | null, baseIntensity: number) {
  if (!viewer.scene) return;
  viewer.sceneEnvBaseIntensity = baseIntensity;
  viewer.scene.environment = texture;
  // syncGraphicsSettings applies envMapIntensity live; leave the read untracked
  // so intensity moves do not rebuild the light rig through the lighting effect.
  viewer.scene.environmentIntensity = baseIntensity * untrack(() => viewerSettings.envMapIntensity);
}

// A textured dome lights the scene as an equirect environment. The texture is
// kept while the path holds: the rig rebuilds on every slider tick, and a
// re-fetch plus a re-dispose per tick would drop the image for a frame each
// time.
// shortcut: USD's dome color is not baked into the texture; upgrade if a
// fixture authors a tinted dome.
function setDomeEnvironment(viewer: RendererKit, file: string, intensity: number) {
  if (viewer.sceneEnvPath !== file) {
    // A second textured dome must not leak the first one's image.
    releaseDome(viewer);
    const loader = isExrPath(file) ? pickTextureLoader(file) : new THREE.TextureLoader();
    const texture = loader.load(
      assetUrl(file),
      () => {
        // The image lands after the rig already rendered its placeholder.
        if (viewer.sceneEnvPath === file) requestShadowUpdate();
      },
      undefined,
      () => {
        // Fail-soft: the stage still renders, on the light it authored. A newer
        // dome that already won is left alone.
        if (viewer.sceneEnvPath !== file) return;
        releaseDome(viewer);
        setSceneEnvironment(viewer, null, 1);
        requestShadowUpdate();
      },
    ) as THREE.Texture;
    texture.mapping = THREE.EquirectangularReflectionMapping;
    // shortcut: a degenerate equirect (1x1) samples as black in three's
    // environment lookup, so a dome must point at a real 2:1 image or the
    // stage goes dark; upgrade if a guard against tiny maps is ever needed.
    // EXR carries linear float data; an image file is sRGB-encoded.
    texture.colorSpace = isExrPath(file) ? THREE.NoColorSpace : THREE.SRGBColorSpace;
    viewer.sceneEnv = texture;
    viewer.sceneEnvPath = file;
  }
  if (viewer.scene && viewer.sceneEnv) {
    setSceneEnvironment(viewer, viewer.sceneEnv, intensity);
  }
}

function buildSceneLight(
  viewer: RendererKit,
  info: LightInfo,
  settings: SceneLightSettings,
): THREE.Light | null {
  const units = settings.lightUnits ?? "usd";
  const intensity =
    (units === "usd" ? usdLightIntensity(info) : lightIntensity(info)) * settings.sceneLightScale;
  const color = new THREE.Color(info.color[0] ?? 1, info.color[1] ?? 1, info.color[2] ?? 1);

  if (info.kind === "dome") {
    // An untextured dome is one flat fill: its color at its intensity.
    if (!info.texture_file) return new THREE.AmbientLight(color, intensity);
    setDomeEnvironment(viewer, info.texture_file, intensity);
    return null;
  }

  // The light's own place, or the shared anchor when it carries no transform
  // (which then aims at the origin, where the geometry is re-centred).
  const pose = lightPose(viewer, info);
  const position = pose ? pose.position : lightAnchor(viewer);
  const forward = pose ? pose.forward : position.clone().negate().normalize();
  const aim = position.clone().add(forward);
  let light: THREE.Light;

  switch (info.kind) {
    case "distant": {
      const distant = new THREE.DirectionalLight(color, intensity);
      // A distant light's own orientation IS its direction: put it back along
      // its aim so its shadow camera sees the stage in front of it.
      distant.position.copy(position).addScaledVector(forward, -2 * viewer.sceneSize);
      distant.target.position.copy(position);
      distant.target.updateMatrixWorld();
      // shortcut: USD's DistantLight.angle is the emitter's angular diameter
      // (soft-shadow size) and three's DirectionalLight has no equivalent knob,
      // so `angle` stays authored data unused for direction; upgrade if three
      // grows a directional soft-shadow radius.
      light = distant;
      break;
    }
    case "rect": {
      const rect = new THREE.RectAreaLight(color, intensity, info.width ?? 1, info.height ?? 1);
      rect.position.copy(position);
      // three's lookAt points a light's -Z at the target, as USD's does.
      rect.lookAt(aim);
      light = rect;
      break;
    }
    default: {
      // Sphere, disk and cylinder: a point at the source. USD's radius sizes the
      // emitting surface, which three has no per-light knob for, so it becomes a
      // generous falloff cutoff (shortcut: radius 0 keeps the light unbounded).
      const radius = info.radius ?? 0;
      const distance = radius > 0 ? radius * 20 : 0;
      if (info.shaping) {
        const spot = new THREE.SpotLight(
          color,
          intensity,
          distance,
          // three's SpotLight.angle is the half-angle and must stay under a
          // right angle, or the cone edge falls apart.
          Math.min(THREE.MathUtils.degToRad(info.shaping.cone_angle), Math.PI / 2 - 1e-3),
          info.shaping.cone_softness,
        );
        spot.position.copy(position);
        spot.target.position.copy(aim);
        spot.target.updateMatrixWorld();
        light = spot;
      } else {
        // shortcut: three has no axis light, so a cylinder's length and its
        // flat ends are not modeled — it lights as a point.
        const point = new THREE.PointLight(color, intensity, distance);
        point.position.copy(position);
        light = point;
      }
    }
  }

  // three throws shadows from directional, spot and point lights only: a rect
  // area light has no shadow support, so its casts_shadow cannot be honoured.
  const shadow = (light as THREE.DirectionalLight).shadow;
  if (
    settings.shadowsEnabled &&
    info.casts_shadow &&
    shadow &&
    !(light as THREE.RectAreaLight).isRectAreaLight
  ) {
    light.castShadow = true;
    // three's own default is 512; the studio rig sizes its map from the same
    // setting, so both lighting sources stay consistent.
    shadow.mapSize.width = settings.shadowMapSize;
    shadow.mapSize.height = settings.shadowMapSize;
    shadow.bias = SHADOW_BASE_BIAS * settings.shadowBiasScale;
    const reach = viewer.sceneSize * 1.2;
    shadow.normalBias = shadowNormalBias(reach, settings.shadowMapSize) * settings.shadowBiasScale;
    if ((light as THREE.DirectionalLight).isDirectionalLight) {
      // The default ortho bounds cover 5 units: the stage's own extent decides.
      shadow.camera.left = -reach;
      shadow.camera.right = reach;
      shadow.camera.top = reach;
      shadow.camera.bottom = -reach;
      shadow.camera.far = viewer.sceneSize * 4;
      shadow.camera.updateProjectionMatrix();
    } else if ((light as THREE.PointLight).isPointLight) {
      (light as THREE.PointLight).shadow.camera.far = viewer.sceneSize * 4;
    }
  }

  return light;
}

// Spec R3: scene lights replace the rig entirely. Rebuilds per load and per
// settings change, so the previous build is disposed first. Auto keeps the
// studio environment when no dome is enabled; explicit Scene leaves it null.
export function syncSceneLights(viewer: RendererKit, lights: LightInfo[], settings: SceneLightSettings) {
  // The lights go, the dome stays: a scale-slider tick rebuilds the rig and
  // must not re-fetch and re-dispose the environment image.
  releaseSceneLights(viewer);
  // The studio key and fill would double the stage's own light.
  if (viewer.ambientLight) viewer.ambientLight.visible = false;
  if (viewer.dirLight) viewer.dirLight.visible = false;
  applyToneExposure(viewer);

  // Auto keeps the studio fallback only when the stage authors no dome at all.
  // Explicit/legacy Scene leaves the environment null, and an untextured dome
  // keeps its own no-environment behavior.
  const hasEnabledDome = lights.some((info) => info.enabled && info.kind === "dome");
  const texturedDome = lights.some((info) => info.enabled && info.kind === "dome" && info.texture_file);
  if (!texturedDome) {
    releaseDome(viewer);
    const fallback = settings.lightingSource === "auto" && !hasEnabledDome ? viewer.baseEnvironment : null;
    setSceneEnvironment(viewer, fallback, 1);
  }

  for (const info of lights) {
    // `enabled` is the prim's computed visibility: an invisible light is off.
    if (!info.enabled) continue;
    const light = buildSceneLight(viewer, info, settings);
    if (!light) continue;
    viewer.sceneLights.push(light);
    viewer.scene?.add(light);
  }

  // The frozen shadow map still holds the rig's shadows.
  requestShadowUpdate();
}

// Drops the built scene lights; true when there was one.
function releaseSceneLights(viewer: RendererKit): boolean {
  const had = viewer.sceneLights.length > 0;
  for (const light of viewer.sceneLights) {
    viewer.scene?.remove(light);
    // Light.dispose() frees no shadow render target, and the rig rebuilds on
    // every slider tick: an undisposed one leaks per rebuild. LightShadow's
    // own dispose frees the map and the map pass both; the hand-rolled map
    // dispose leaked the VSM map pass.
    (light as THREE.DirectionalLight).shadow?.dispose();
    light.dispose();
  }
  viewer.sceneLights.length = 0;
  return had;
}

// Shows the studio rig again; true when either light was hidden.
function restoreRig(viewer: RendererKit): boolean {
  let shown = false;
  if (viewer.ambientLight && !viewer.ambientLight.visible) {
    viewer.ambientLight.visible = true;
    shown = true;
  }
  if (viewer.dirLight && !viewer.dirLight.visible) {
    viewer.dirLight.visible = true;
    shown = true;
  }
  return shown;
}

// Back to the studio rig: drop the stage lights, put the studio environment
// back and show the rig again. The rig and environment restores are
// unconditional — explicit Scene may have left no environment at all, so an
// early return would keep the viewport dark on the studio source.
export function clearSceneLights(viewer: RendererKit) {
  const released = releaseSceneLights(viewer);
  const dome = releaseDome(viewer);
  const rig = restoreRig(viewer);
  setSceneEnvironment(viewer, viewer.baseEnvironment, 1);
  if (released || dome || rig) requestShadowUpdate();
}
