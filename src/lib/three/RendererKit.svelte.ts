import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RectAreaLightUniformsLib } from "three/addons/lights/RectAreaLightUniformsLib.js";
// @ts-ignore
import Stats from "three/addons/libs/stats.module.js";
import { viewerSettings } from "#lib/state/viewerSettings.svelte.js";
import { controlsState } from "#lib/state/controlsState.svelte.js";
import { showMainWindow } from "#lib/platform/commands.js";
import * as frameDiag from "#lib/perf/frameDiag.js";
import {
  SHADOW_BASE_BIAS,
  consumeShadowUpdate,
  initOnDemandShadows,
  renderWithShadowUpdate,
  requestShadowUpdate,
} from "#lib/three/shadowMapUpdate.js";
import { nextFrameTime, shouldRenderFrame } from "#lib/three/fpsLimiter.js";
import { configureTextureSupport } from "#lib/render/textureLoaders.js";
import type { CameraInfo, LightInfo } from "#lib/stage/types.js";
import { gpuNameFromRenderer } from "#lib/three/gpuName.js";
import {
  applyRigidOrbitAroundPivot,
  applyYawAtCameraInPlace,
  computeLookAtQuaternion,
  easeOutCubic,
  isOrbitPress,
  ORBIT_PIVOT_ON_GIZMO_HEX,
  SELECTION_BOX_DEFAULT_HEX,
} from "#lib/render/orbitTarget.js";

// Same threshold as OrbitControls' motion check, so its per-frame lookAt / spherical round-trip noise does not count as movement.
const CAMERA_POSE_EPSILON = 1e-6;
const MIN_CAMERA_PIVOT_DISTANCE = 1e-4;
// Same factor OrbitControls uses for its zoom/pan damping.
const ORBIT_DAMPING_FACTOR = 0.05;
// The factor is authored at 60 fps; a longer frame decays harder so the coast
// lasts the same wall-clock time at any frame rate.
const ORBIT_DAMPING_REFERENCE_MS = 1000 / 60;
// Smoothing window for the pointer speed that seeds a flick, and the longest gap
// a single pointer event may span so a pause before the flick cannot dilute it.
const ORBIT_SPEED_WINDOW_MS = 40;
const ORBIT_INERTIA_MIN_SPEED = 0.02; // pixels per millisecond
const ORBIT_INERTIA_STALE_MS = 100;
const orbitForwardScratch = new THREE.Vector3();

interface CameraFocusTurn {
  from: THREE.Quaternion;
  to: THREE.Quaternion;
  startedAt: number;
  durationMs: number;
}

export class RendererKit {
  canvas: HTMLCanvasElement | null = null;
  renderer = $state.raw<THREE.WebGLRenderer>() as THREE.WebGLRenderer;
  scene = $state.raw<THREE.Scene>() as THREE.Scene;
  camera = $state.raw<THREE.PerspectiveCamera>() as THREE.PerspectiveCamera;
  controls = $state.raw<OrbitControls>() as OrbitControls;

  gridHelper = $state.raw<THREE.GridHelper | null>(null);
  sceneBox = $state.raw<THREE.Box3>(new THREE.Box3());
  boxHelper = $state.raw<THREE.Box3Helper | null>(null);
  selectionHelper = $state.raw<THREE.Box3Helper | null>(null);
  selectionHelpers = $state.raw<THREE.Box3Helper[]>([]);
  selectedNode = $state.raw<any | null>(null);
  selectionNodes = $state.raw<THREE.Object3D[]>([]);
  orbitDragging = false;
  orbitPivotCenter = new THREE.Vector3();
  public orbitPivotOnGizmo = false;
  orbitBlockedProvider: (() => boolean) | null = null;

  dirLight = $state.raw<THREE.DirectionalLight | null>(null);
  ambientLight = $state.raw<THREE.AmbientLight | null>(null);
  // The stage's light prims as last fetched (reactive: the light builder
  // re-runs when a load replaces them) and the three lights built from them.
  // The rest is bookkeeping for the rebuild and its dispose.
  stageLights = $state.raw<LightInfo[]>([]);
  // The stage's camera prims as last fetched (the look-through picker's
  // source), one fetch per load, same shape as the lights above.
  stageCameras = $state.raw<CameraInfo[]>([]);
  sceneLights: THREE.Light[] = [];
  sceneEnv: THREE.Texture | null = null;
  // Authored base intensity for scene.environment; envMapIntensity scales it.
  sceneEnvBaseIntensity = 1;
  // The file the dome environment was built from: an unchanged path reuses the
  // texture instead of re-fetching it on every rig rebuild.
  sceneEnvPath: string | null = null;
  // Studio RoomEnvironment PMREM: Auto's fallback when the stage authors no dome.
  baseEnvironment: THREE.Texture | null = null;
  stats: any = null;

  loadedGroup = $state.raw<THREE.Group | null>(null);
  // Playback driver hook. When the host assigns this, each
  // animation-frame tick advances the playhead with the frame delta in
  // seconds; null = nothing animates.
  onAdvanceTime: ((deltaSeconds: number) => void) | null = null;
  // Per-frame gizmo pose hook: the gizmo policy re-anchors the gizmo from
  // the live selected node, exactly like the selection box below.
  onFrameGizmoSync: (() => void) | null = null;
  timer: THREE.Timer;
  usdCameras = $state<THREE.Camera[]>([]);
  activeCameraIndex = $state<number>(-1);

  hasAnimation = $state<boolean>(false);
  isPlayingAnim = $state<boolean>(true);
  animationDuration = $state<number>(0);
  animationProgress = $state<number>(0);
  // The export steps the playhead frame by frame; the timeline UI must not
  // follow it. null = live, a number pins what the UI shows.
  frozenProgress = $state<number | null>(null);
  isDraggingAnim = $state<boolean>(false);

  triangleCount = $state<number>(0);
  sceneCenter = $state.raw<THREE.Vector3>(new THREE.Vector3(0, 0, 0));
  sceneSize = $state<number>(10);
  // Bridge-pinned view (dev probe): reapplied after every framing so
  // screenshots stay comparable across rebuilds.
  pinnedCamera = $state.raw<{ position: THREE.Vector3; target: THREE.Vector3 } | null>(null);
  // The camera prim the view was framed from, so the rendering tab's picker
  // can show it; null means free camera.
  pinnedCameraPath = $state.raw<string | null>(null);
  // The view the viewer had before the first look-through: releasing a stage
  // camera restores it. Kept across a second pick, so release returns to the
  // view from before the first one.
  savedView = $state.raw<{
    position: THREE.Vector3;
    target: THREE.Vector3;
    fov: number;
    near: number;
    far: number;
  } | null>(null);

  // Settings
  showWireframe = $state(false);
  showGrid = $state(true);
  showBoundingBox = $state(false);
  backgroundColor = $state("#1e1e1e");
  fov = $state<number>(75);
  enableDamping = $state<boolean>(false);

  // Internal loop state
  private animationFrameId: number = 0;
  private orbitButton = -1;
  private orbitPointerId = -1;
  private orbitLastX = 0;
  private orbitLastY = 0;
  // Orbit velocity in pixels per millisecond: tracks the pointer during a drag,
  // then coasts after release, decaying by ORBIT_DAMPING_FACTOR per 60 Hz
  // reference frame.
  private orbitInertiaX = 0;
  private orbitInertiaY = 0;
  private orbitSpeedSeeded = false;
  private orbitLastMoveAt = 0;
  private removeOrbitListeners: (() => void) | null = null;
  private lastFrameTime = 0;
  private lastNavTime = performance.now();
  private lastRenderCamera: THREE.Camera | null = null;
  private lastRenderPosition = new THREE.Vector3();
  private lastRenderQuaternion = new THREE.Quaternion();
  private wasExportParked = false;
  // Previous play state, for the play -> pause snapshot edge.
  private wasPlaying = false;
  private hasShownWindow = false;
  private resizeObserver: ResizeObserver | null = null;
  private cameraFocusTurn: CameraFocusTurn | null = null;
  private readonly onUserCameraFocusCancel = () => {
    this.cancelCameraFocus();
  };
  public keysPressed = new Set<string>();
  public showExportModal = $state(false);

  // The exporter owns the renderer size while the modal is open; a viewport
  // resize would fight its capture dimensions.
  private onResize = () => {
    if (!this.canvas || this.showExportModal) return;
    const width = this.canvas?.parentElement?.clientWidth || this.canvas?.clientWidth || 800;
    const height = this.canvas?.parentElement?.clientHeight || this.canvas?.clientHeight || 600;

    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    requestShadowUpdate();
  };

  constructor() {
    this.timer = new THREE.Timer();
    if (import.meta.env.DEV && typeof window !== "undefined") {
      (window as any).__usdbeeKit = this;
    }
  }

  public init(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1e1e1e);

    const w = this.canvas?.clientWidth || 800;
    const h = this.canvas?.clientHeight || 600;
    const aspect = w / h;
    this.camera = new THREE.PerspectiveCamera(this.fov, aspect, 0.1, 1000);
    this.camera.position.z = 3;

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: true,
    });
    this.renderer.setSize(w, h, false);
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    initOnDemandShadows(this.renderer.shadowMap);
    // KTX2 transcode targets come from this renderer's WebGL extensions.
    configureTextureSupport(this.renderer);

    const pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    // A stage dome light replaces the studio environment while scene lights
    // are on; Auto keeps it when no dome is authored, explicit Scene clears it,
    // and clearing scene lights restores it.
    this.baseEnvironment = this.scene.environment;
    // One global init for the LTC tables the rect area light shader samples.
    RectAreaLightUniformsLib.init();

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    // Rotate drags orbit the saved pivot directly; OrbitControls keeps zoom and pan.
    this.controls.enableRotate = false;
    this.orbitPivotCenter.copy(this.controls.target);
    this.controls.enableDamping = this.enableDamping;
    this.controls.dampingFactor = ORBIT_DAMPING_FACTOR;
    // Any user camera move ends a bridge pin, or the next rebuild snaps the
    // view back to where the palette put it. A deliberate orbit also owns the
    // view from then on, so a later release keeps the pose the user sees.
    this.controls.addEventListener("start", () => {
      this.pinnedCamera = null;
      this.pinnedCameraPath = null;
      this.savedView = null;
    });

    // Patch controls to handle invert settings reactively
    const rawControls = this.controls as any;
    if (rawControls._rotateLeft && rawControls._rotateUp) {
      const orig_rotateLeft = rawControls._rotateLeft.bind(rawControls);
      const orig_rotateUp = rawControls._rotateUp.bind(rawControls);
      rawControls._rotateLeft = (angle: number) => {
        orig_rotateLeft(controlsState.invertMouseX ? -angle : angle);
      };
      rawControls._rotateUp = (angle: number) => {
        orig_rotateUp(controlsState.invertMouseY ? -angle : angle);
      };
    }

    const onPointerDown = (e: PointerEvent) => {
      if (
        this.orbitDragging ||
        !this.controls ||
        !this.controls.enabled ||
        e.altKey ||
        this.orbitBlockedProvider?.()
      )
        return;
      const mouseButtons = this.controls.mouseButtons;
      const mapped = {
        LEFT: mouseButtons?.LEFT ?? -1,
        MIDDLE: mouseButtons?.MIDDLE ?? -1,
        RIGHT: mouseButtons?.RIGHT ?? -1,
      };
      if (isOrbitPress(e.button, mapped, e)) {
        this.orbitDragging = true;
        this.orbitButton = e.button;
        this.orbitPointerId = e.pointerId;
        this.orbitLastX = e.clientX;
        this.orbitLastY = e.clientY;
        this.orbitLastMoveAt = performance.now();
        this.resetOrbitInertia();
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!this.orbitDragging || e.pointerId !== this.orbitPointerId) return;
      const dx = e.clientX - this.orbitLastX;
      const dy = e.clientY - this.orbitLastY;
      this.orbitLastX = e.clientX;
      this.orbitLastY = e.clientY;
      if (dx !== 0 || dy !== 0) {
        this.orbitByPixels(dx, dy);
        this.trackOrbitSpeed(dx, dy);
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerId === this.orbitPointerId && e.button === this.orbitButton) {
        this.orbitDragging = false;
        this.orbitButton = -1;
        this.orbitPointerId = -1;
        // A flick released after a pause must not keep turning the camera.
        if (performance.now() - this.orbitLastMoveAt > ORBIT_INERTIA_STALE_MS) {
          this.resetOrbitInertia();
        }
      }
    };
    const clearOrbit = () => {
      this.orbitDragging = false;
      this.orbitButton = -1;
      this.orbitPointerId = -1;
      this.resetOrbitInertia();
    };
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointerdown", this.onUserCameraFocusCancel);
    canvas.addEventListener("wheel", this.onUserCameraFocusCancel, { passive: true });
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", clearOrbit);
    window.addEventListener("blur", clearOrbit);
    this.removeOrbitListeners = () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerdown", this.onUserCameraFocusCancel);
      canvas.removeEventListener("wheel", this.onUserCameraFocusCancel);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", clearOrbit);
      window.removeEventListener("blur", clearOrbit);
    };

    this.gridHelper = new THREE.GridHelper(100, 100, 0x888888, 0x444444);
    this.gridHelper.visible = this.showGrid;
    this.scene.add(this.gridHelper);

    this.stats = new Stats();
    this.stats.dom.style.position = "absolute";
    this.stats.dom.style.top = "10px";
    this.stats.dom.style.right = "10px";
    this.stats.dom.style.left = "auto";
    // three's Stats ships z-index 10000; demote the readout under the app's
    // chrome so overlays the user opened (bell panel, command palette) win.
    this.stats.dom.style.zIndex = "5";
    if (this.canvas && this.canvas?.parentElement) {
      this.canvas?.parentElement.appendChild(this.stats.dom);
    }

    (window as any).__usdbeePerf = {
      snapshot: () => frameDiag.snapshot(),
      reset: () => frameDiag.reset(),
    };

    this.ambientLight = new THREE.AmbientLight(0xffffff, 0.4);
    this.scene.add(this.ambientLight);

    this.dirLight = new THREE.DirectionalLight(0xffffff, 2.0);
    this.dirLight.position.set(5, 10, 7);
    this.dirLight.castShadow = true;
    this.dirLight.shadow.mapSize.width = 2048;
    this.dirLight.shadow.mapSize.height = 2048;
    this.dirLight.shadow.bias = SHADOW_BASE_BIAS * viewerSettings.shadowBiasScale;
    this.scene.add(this.dirLight);

    this.resizeObserver = new ResizeObserver(this.onResize);

    if (this.canvas?.parentElement) {
      this.resizeObserver.observe(this.canvas?.parentElement);
    }

    this.animate();
  }

  public activeGpuName(): string {
    return gpuNameFromRenderer(this.renderer);
  }

  private animate = (time: DOMHighResTimeStamp = 0) => {
    this.animationFrameId = requestAnimationFrame(this.animate);
    // Read at callback start instead of trusting the rAF argument: the webview
    // reports its own clock there, and gating on it turns timestamp jitter into
    // render-cadence wobble.
    const now = performance.now();
    frameDiag.onRaf(time);

    if (this.showExportModal) {
      // The exporter poses and draws on its own; those frames would outlive
      // the export in the 10 s rings. Parked is the seam to drop them.
      frameDiag.reset();
      this.lastFrameTime = now;
      this.lastNavTime = now;
      this.timer.update(now); // Drain accumulated time so playback doesn't jump
      this.resetOrbitInertia();
      this.wasExportParked = true;
      return;
    }
    if (this.wasExportParked) {
      this.wasExportParked = false;
      // The export/preview resized the canvas and changed the camera lens.
      requestShadowUpdate();
    }

    const maxFps = viewerSettings.maxFps;
    if (maxFps > 0) {
      const interval = 1000 / maxFps;
      // The first tick is init's synchronous call, on a clock that has not run
      // yet: with no anchor to pace against, gating it would drop the frame.
      const noAnchorYet = this.lastFrameTime === 0;
      if (!noAnchorYet && !shouldRenderFrame(now, this.lastFrameTime, interval)) {
        frameDiag.onThrottled();
        return;
      }
      this.lastFrameTime = noAnchorYet ? now : nextFrameTime(now, this.lastFrameTime, interval);
    } else {
      this.lastFrameTime = now;
    }

    // Play -> pause prints; pause -> play drops the paused span so it is
    // not recorded as one giant pose interval.
    if (this.wasPlaying !== this.isPlayingAnim) {
      this.wasPlaying = this.isPlayingAnim;
      if (this.isPlayingAnim) frameDiag.onPoseResync();
      else if (import.meta.env.DEV) console.table(frameDiag.snapshot());
    }

    if (this.onAdvanceTime && !this.isDraggingAnim) {
      this.timer.update(now);
      const delta = this.timer.getDelta();
      if (this.isPlayingAnim) this.onAdvanceTime(delta);
    } else {
      this.timer.update(now);
    }

    if (this.keysPressed.size > 0 && this.camera && this.controls) {
      const currentNavTime = performance.now();
      const navDt = Math.min((currentNavTime - this.lastNavTime) / 1000, 0.1);
      const baseSpeed = Math.max(1.0, this.sceneSize * 0.5) * navDt;
      const speed = baseSpeed * controlsState.moveSpeedFactor;
      const turnSpeed = 1.5 * navDt;

      let moved = false;
      const forward = new THREE.Vector3();
      this.camera.getWorldDirection(forward);
      const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize();

      if (this.keysPressed.has(controlsState.keybindings.forward)) {
        this.camera.position.addScaledVector(forward, speed);
        this.controls.target.addScaledVector(forward, speed);
        this.orbitPivotCenter.addScaledVector(forward, speed);
        moved = true;
      }
      if (this.keysPressed.has(controlsState.keybindings.backward)) {
        this.camera.position.addScaledVector(forward, -speed);
        this.controls.target.addScaledVector(forward, -speed);
        this.orbitPivotCenter.addScaledVector(forward, -speed);
        moved = true;
      }
      if (this.keysPressed.has(controlsState.keybindings.left)) {
        this.camera.position.addScaledVector(right, -speed);
        this.controls.target.addScaledVector(right, -speed);
        this.orbitPivotCenter.addScaledVector(right, -speed);
        moved = true;
      }
      if (this.keysPressed.has(controlsState.keybindings.right)) {
        this.camera.position.addScaledVector(right, speed);
        this.controls.target.addScaledVector(right, speed);
        this.orbitPivotCenter.addScaledVector(right, speed);
        moved = true;
      }
      if (this.keysPressed.has(controlsState.keybindings.up)) {
        this.camera.position.addScaledVector(this.camera.up, speed);
        this.controls.target.addScaledVector(this.camera.up, speed);
        this.orbitPivotCenter.addScaledVector(this.camera.up, speed);
        moved = true;
      }
      if (this.keysPressed.has(controlsState.keybindings.down)) {
        this.camera.position.addScaledVector(this.camera.up, -speed);
        this.controls.target.addScaledVector(this.camera.up, -speed);
        this.orbitPivotCenter.addScaledVector(this.camera.up, -speed);
        moved = true;
      }

      if (this.keysPressed.has(controlsState.keybindings.turnLeft)) {
        applyYawAtCameraInPlace(
          this.camera.position,
          this.camera.quaternion,
          this.orbitPivotCenter,
          turnSpeed,
          this.camera.up,
        );
        this.syncOrbitControlTarget();
        moved = true;
      }
      if (this.keysPressed.has(controlsState.keybindings.turnRight)) {
        applyYawAtCameraInPlace(
          this.camera.position,
          this.camera.quaternion,
          this.orbitPivotCenter,
          -turnSpeed,
          this.camera.up,
        );
        this.syncOrbitControlTarget();
        moved = true;
      }
      if (moved) this.camera.updateProjectionMatrix();
    }
    this.lastNavTime = performance.now();
    this.advanceCameraFocus(performance.now());

    if (
      (this.controls && !this.controls.enabled) ||
      this.activeCameraIndex >= 0 ||
      (this.orbitBlockedProvider && this.orbitBlockedProvider())
    ) {
      this.orbitDragging = false;
    }

    this.advanceOrbitInertia();

    const controlsChanged = this.controls ? this.controls.update() : false;
    if (this.stats) this.stats.update();
    if (this.showBoundingBox && this.loadedGroup) {
      this.sceneBox.setFromObject(this.loadedGroup, true);
    }
    const pairs = this.selectionPairs();
    if (pairs.length > 0) {
      // The selected prims keep animating, so the boxes follow them every frame.
      this.refreshSelectionBox();
    } else {
      // A cleared selection must take the last-drawn boxes with it.
      const helpers = new Set<THREE.Box3Helper>();
      if (this.selectionHelper) helpers.add(this.selectionHelper);
      for (const h of this.selectionHelpers ?? []) helpers.add(h);
      let anyVisible = false;
      for (const h of helpers) if (h.visible) anyVisible = true;
      if (anyVisible) requestShadowUpdate();
      for (const h of helpers) h.visible = false;
    }
    // After the selection box: the gizmo anchor reuses its center.
    this.onFrameGizmoSync?.();

    const renderCam =
      this.activeCameraIndex >= 0 && this.usdCameras[this.activeCameraIndex]
        ? this.usdCameras[this.activeCameraIndex]
        : this.camera;

    if (this.activeCameraIndex >= 0 && this.usdCameras[this.activeCameraIndex]) {
      const c = this.usdCameras[this.activeCameraIndex] as THREE.PerspectiveCamera;

      if (c.aspect !== undefined) {
        const width = this.canvas?.parentElement?.clientWidth || this.canvas?.clientWidth;
        const height = this.canvas?.parentElement?.clientHeight || this.canvas?.clientHeight;
        if (width !== undefined && height !== undefined) c.aspect = width / height;
        c.updateProjectionMatrix();
      }
    }

    if (!this.scene) return;
    const cameraChanged = this.lastRenderCamera !== renderCam;
    this.lastRenderCamera = renderCam;
    const cameraMoved =
      renderCam.position.distanceToSquared(this.lastRenderPosition) > CAMERA_POSE_EPSILON ||
      8 * (1 - Math.abs(renderCam.quaternion.dot(this.lastRenderQuaternion))) > CAMERA_POSE_EPSILON;
    const shadowUpdate = consumeShadowUpdate();
    if (shadowUpdate || controlsChanged || cameraChanged || cameraMoved) {
      // The diag keeps two clocks on purpose. onRaf above stamps the rAF
      // timestamp (scheduler jitter); the render ring takes the same sample the
      // gate decided on, so renderFps measures the cadence the cap produces
      // rather than the clock the gate stopped trusting.
      frameDiag.onRender(now);
      renderWithShadowUpdate(this.renderer, this.scene, renderCam as THREE.Camera, shadowUpdate);
      this.lastRenderPosition.copy(renderCam.position);
      this.lastRenderQuaternion.copy(renderCam.quaternion);
    }

    if (!this.hasShownWindow) {
      this.hasShownWindow = true;
      showMainWindow().catch((err) => console.error("Could not show window", err));
    }
  };

  // Production bind sets both arrays; tests and post-reset states may set only the primary fields.
  private selectionPairs(): { node: THREE.Object3D; helper: THREE.Box3Helper }[] {
    const helpers = this.selectionHelpers ?? [];
    const nodes = this.selectionNodes ?? [];
    if (helpers.length > 0) {
      const pairs: { node: THREE.Object3D; helper: THREE.Box3Helper }[] = [];
      for (let i = 0; i < helpers.length; i++) {
        const node = nodes[i];
        if (node) pairs.push({ node, helper: helpers[i] });
      }
      return pairs;
    }
    return this.selectedNode && this.selectionHelper
      ? [{ node: this.selectedNode, helper: this.selectionHelper }]
      : [];
  }

  // One selection-box rescan from the current selection, over the selection's
  // subtree only. setFromObject reuses each geometry's cached bounding box, so
  // only geometry a pose invalidated (playback nulls the animated geometry's
  // box, so this is at most one vertex walk per pose) pays for its vertices.
  public refreshSelectionBox() {
    const pairs = this.selectionPairs();
    if (pairs.length === 0) return;
    const targetHex = this.orbitPivotOnGizmo ? ORBIT_PIVOT_ON_GIZMO_HEX : SELECTION_BOX_DEFAULT_HEX;
    for (const { node, helper } of pairs) {
      helper.box.setFromObject(node, false);
      const visible = !helper.box.isEmpty();
      if (helper.visible !== visible) {
        helper.visible = visible;
        requestShadowUpdate();
      }
      const mat = helper.material as THREE.LineBasicMaterial;
      if (mat.color.getHex() !== targetHex) {
        mat.color.setHex(targetHex);
        // Line color change alone does not satisfy animate's render gate when camera is idle.
        requestShadowUpdate();
      }
    }
  }

  public dispose() {
    if (this.animationFrameId) cancelAnimationFrame(this.animationFrameId);
    this.removeOrbitListeners?.();
    this.removeOrbitListeners = null;
    this.orbitDragging = false;
    this.orbitButton = -1;
    this.orbitPointerId = -1;
    this.resetOrbitInertia();
    if (this.renderer) this.renderer.dispose();
    if (this.resizeObserver) this.resizeObserver.disconnect();
  }

  public get isFocusingCamera(): boolean {
    return this.cameraFocusTurn !== null;
  }

  public cancelCameraFocus(): void {
    this.cameraFocusTurn = null;
  }

  private hasNavKeyPressed(): boolean {
    const kb = controlsState.keybindings;
    return (
      this.keysPressed.has(kb.forward) ||
      this.keysPressed.has(kb.backward) ||
      this.keysPressed.has(kb.left) ||
      this.keysPressed.has(kb.right) ||
      this.keysPressed.has(kb.up) ||
      this.keysPressed.has(kb.down) ||
      this.keysPressed.has(kb.turnLeft) ||
      this.keysPressed.has(kb.turnRight)
    );
  }

  public focusCameraOnPoint(target: THREE.Vector3, durationMs = 300): boolean {
    if (
      !this.camera ||
      !this.controls ||
      this.controls.enabled === false ||
      this.activeCameraIndex >= 0 ||
      this.orbitDragging
    )
      return false;
    if (this.camera.position.distanceTo(target) < MIN_CAMERA_PIVOT_DISTANCE) return false;

    // Drop pending OrbitControls damping inertia so update() never moves camera position or target mid-turn.
    const damping = this.controls as unknown as {
      _sphericalDelta?: THREE.Spherical;
      _panOffset?: THREE.Vector3;
      _scale?: number;
    };
    damping._sphericalDelta?.set(0, 0, 0);
    damping._panOffset?.set(0, 0, 0);
    if (damping._scale !== undefined) damping._scale = 1;

    const to = computeLookAtQuaternion(this.camera.position, target, this.camera.up);
    // Like any deliberate orbit: focused view owns the camera from now on, not an old pin.
    this.pinnedCamera = null;
    this.pinnedCameraPath = null;
    this.savedView = null;
    this.orbitPivotCenter.copy(target);
    this.orbitPivotOnGizmo = true;

    if (durationMs <= 0) {
      this.cameraFocusTurn = null;
      this.camera.quaternion.copy(to);
      this.syncOrbitControlTarget();
      this.controls.update();
      requestShadowUpdate();
      return true;
    }

    this.cameraFocusTurn = {
      from: this.camera.quaternion.clone(),
      to,
      startedAt: performance.now(),
      durationMs,
    };
    requestShadowUpdate();
    return true;
  }

  public advanceCameraFocus(nowMs: number = performance.now()): boolean {
    const turn = this.cameraFocusTurn;
    if (!turn) return false;
    if (
      !this.camera ||
      !this.controls ||
      this.activeCameraIndex >= 0 ||
      this.orbitDragging ||
      this.hasNavKeyPressed()
    ) {
      this.cameraFocusTurn = null;
      return false;
    }

    const u = (nowMs - turn.startedAt) / turn.durationMs;
    if (u >= 1) {
      this.cameraFocusTurn = null;
      this.camera.quaternion.copy(turn.to);
      this.syncOrbitControlTarget();
      this.controls.update();
      requestShadowUpdate();
      return false;
    }

    this.camera.quaternion.slerpQuaternions(turn.from, turn.to, easeOutCubic(u));
    this.syncOrbitControlTarget();
    requestShadowUpdate();
    return true;
  }

  public setOrbitPivotCenter(center: THREE.Vector3): void {
    this.orbitPivotCenter.copy(center);
    this.orbitPivotOnGizmo = false;
  }

  public setOrbitPivotOnGizmo(onGizmo: boolean): void {
    this.orbitPivotOnGizmo = onGizmo;
  }

  public resetOrbitPivotToTarget(): void {
    this.cancelCameraFocus();
    this.orbitPivotOnGizmo = false;
    if (!this.controls) return;
    this.orbitPivotCenter.copy(this.controls.target);
  }

  public orbitByPixels(dxPixels: number, dyPixels: number, viewportHeight?: number): void {
    if (
      !this.camera ||
      !this.controls ||
      this.controls.enabled === false ||
      this.activeCameraIndex >= 0 ||
      this.orbitBlockedProvider?.()
    )
      return;
    this.cancelCameraFocus();
    const radius = this.camera.position.distanceTo(this.orbitPivotCenter);
    if (radius < MIN_CAMERA_PIVOT_DISTANCE) return;
    applyRigidOrbitAroundPivot(
      this.orbitPivotCenter,
      this.camera.position,
      this.camera.quaternion,
      dxPixels,
      dyPixels,
      viewportHeight ?? this.renderer?.domElement?.clientHeight ?? 1,
      controlsState.invertMouseX,
      controlsState.invertMouseY,
    );
    if (dxPixels !== 0 || dyPixels !== 0) {
      this.pinnedCamera = null;
      this.pinnedCameraPath = null;
      this.savedView = null;
    }
    this.syncOrbitControlTarget();
  }

  private resetOrbitInertia(): void {
    this.orbitInertiaX = 0;
    this.orbitInertiaY = 0;
    this.orbitSpeedSeeded = false;
  }

  private trackOrbitSpeed(dxPixels: number, dyPixels: number): void {
    const now = performance.now();
    const rawDtMs = now - this.orbitLastMoveAt;
    this.orbitLastMoveAt = now;
    if (rawDtMs > ORBIT_SPEED_WINDOW_MS) {
      this.resetOrbitInertia();
      return;
    }
    const dtMs = Math.max(rawDtMs, 1);
    const blend = this.orbitSpeedSeeded ? dtMs / (dtMs + ORBIT_SPEED_WINDOW_MS) : 1;
    this.orbitSpeedSeeded = true;
    this.orbitInertiaX += (dxPixels / dtMs - this.orbitInertiaX) * blend;
    this.orbitInertiaY += (dyPixels / dtMs - this.orbitInertiaY) * blend;
  }

  private advanceOrbitInertia(): void {
    if (this.orbitDragging) return;
    if (
      !this.enableDamping ||
      this.cameraFocusTurn ||
      !this.camera ||
      !this.controls ||
      this.controls.enabled === false ||
      this.activeCameraIndex >= 0 ||
      this.orbitBlockedProvider?.()
    ) {
      this.resetOrbitInertia();
      return;
    }
    if (
      Math.abs(this.orbitInertiaX) < ORBIT_INERTIA_MIN_SPEED &&
      Math.abs(this.orbitInertiaY) < ORBIT_INERTIA_MIN_SPEED
    ) {
      this.resetOrbitInertia();
      return;
    }
    const rawFrameMs = this.timer.getDelta() * 1000;
    if (rawFrameMs > ORBIT_INERTIA_STALE_MS) {
      this.resetOrbitInertia();
      return;
    }
    this.orbitByPixels(this.orbitInertiaX * rawFrameMs, this.orbitInertiaY * rawFrameMs);
    const keep = Math.pow(1 - ORBIT_DAMPING_FACTOR, rawFrameMs / ORBIT_DAMPING_REFERENCE_MS);
    this.orbitInertiaX *= keep;
    this.orbitInertiaY *= keep;
  }

  private syncOrbitControlTarget(): void {
    if (!this.camera || !this.controls) return;
    const radius = this.camera.position.distanceTo(this.orbitPivotCenter);
    if (radius < MIN_CAMERA_PIVOT_DISTANCE) return;
    const forward = this.camera.getWorldDirection(orbitForwardScratch);
    this.controls.target.copy(this.camera.position).addScaledVector(forward, radius);
  }

  public resetCameraView() {
    this.cancelCameraFocus();
    this.orbitPivotOnGizmo = false;
    if (!this.camera || !this.controls || !this.sceneSize) return;

    // Reset View wins over a bridge pin: otherwise the next rebuild puts the
    // pinned view back and reset() restores it. The saved view goes too, or a
    // later release would undo the reset's framing.
    this.pinnedCamera = null;
    this.pinnedCameraPath = null;
    this.savedView = null;
    this.controls.reset();
    this.orbitPivotCenter.copy(this.controls.target);
    this.orbitDragging = false;
    this.resetOrbitInertia();

    this.fov = 75;
    this.camera.fov = this.fov;
    localStorage.setItem("cameraFov", "75");

    this.camera.updateProjectionMatrix();
    this.controls.update();
    requestShadowUpdate();
  }
}
