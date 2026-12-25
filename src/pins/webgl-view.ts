import {
  BufferAttribute,
  Color,
  DirectionalLight,
  DynamicDrawUsage,
  Euler,
  Group,
  HemisphereLight,
  InstancedBufferAttribute,
  InstancedMesh,
  LatheGeometry,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Ray,
  Raycaster,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  SRGBColorSpace,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderer,
  type WebGLRenderTarget,
} from 'three';
import type { PinLayout } from './layout';
import { RAMP_SIZE, type Ramp } from './ramps';
import type { PinSimulation } from './simulation';
import type { Pose, PinView } from './view';

export interface WebGLQuality {
  segments: number;
  shadowSize: number;
  motes: number;
}

const CAMERA_DISTANCE = 6;
const PIN_LENGTH = 0.46;
const KEY_POSITION = new Vector3(-2.5, 3.3, 3.6);
const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);

/**
 * A slim rod with a softly domed head. Vertex colours darken the shaft (a cheap occlusion)
 * and pull it towards red, so shaded yellows turn amber instead of olive.
 */
function createPinGeometry(radius: number, segments: number) {
  const dome = radius * 0.85;
  const profile = [new Vector2(radius, -PIN_LENGTH), new Vector2(radius, -PIN_LENGTH * 0.4), new Vector2(radius, -dome)];
  const rings = segments > 8 ? 4 : 3;
  for (let i = 1; i <= rings; i++) {
    const a = (i / rings) * (Math.PI / 2);
    profile.push(new Vector2(Math.max(0.00001, Math.cos(a) * radius), Math.sin(a) * dome - dome));
  }
  const geometry = new LatheGeometry(profile, segments);
  const position = geometry.getAttribute('position');
  const shade = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i++) {
    const depth = Math.min(1, Math.max(0, -position.getY(i) / PIN_LENGTH));
    const light = 1 - Math.pow(depth, 0.6) * 0.88;
    shade[i * 3] = Math.pow(light, 0.62);
    shade[i * 3 + 1] = Math.pow(light, 1.25);
    shade[i * 3 + 2] = Math.pow(light, 1.3);
  }
  geometry.setAttribute('color', new BufferAttribute(shade, 3));
  return geometry;
}

/** A tiny photo studio: two softboxes and a dim room, baked once into reflections. */
function createStudio(renderer: WebGLRenderer): WebGLRenderTarget {
  const studio = new Scene();
  studio.background = new Color(0x46291f);
  const plane = new PlaneGeometry(1, 1);
  const panel = (color: number, power: number, w: number, h: number, p: [number, number, number]) => {
    const material = new MeshBasicMaterial({ color: new Color(color).multiplyScalar(power) });
    const mesh = new Mesh(plane, material);
    mesh.scale.set(w, h, 1);
    mesh.position.set(...p);
    mesh.lookAt(0, 0, 0);
    studio.add(mesh);
  };
  panel(0xffffff, 11, 4.4, 4.4, [-4.5, 6, 3.4]);
  panel(0xe8f1f8, 4, 2, 8, [7, 1.5, 1]);
  panel(0xffb27a, 1.4, 8, 2, [0, -5, 4]);
  const pmrem = new PMREMGenerator(renderer);
  const target = pmrem.fromScene(studio, 0.035);
  pmrem.dispose();
  studio.traverse((o) => o instanceof Mesh && (o.material as MeshBasicMaterial).dispose());
  plane.dispose();
  return target;
}

/**
 * The sculpture's shadow on the page. Each fragment is traced back along the key light to the
 * plane of the pins and measured against the outline, which stays soft at any size for the
 * price of one quad.
 */
function createPageShadow() {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uInverse: { value: new Matrix4() },
      uLight: { value: KEY_POSITION.clone().normalize() },
      uBoard: { value: 0 },
      uShadow: { value: new Vector4() },
    },
    vertexShader: /* glsl */ `
      uniform mat4 uInverse;
      uniform vec3 uLight;
      varying vec2 vLocal;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vec3 origin = (uInverse * world).xyz;
        vec3 ray = mat3(uInverse) * uLight;
        vLocal = (origin - ray * ((origin.y + 0.1) / ray.y)).xz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uBoard;
      uniform vec4 uShadow;
      varying vec2 vLocal;
      void main() {
        float disc = length(vLocal) - 1.0;
        vec2 q = abs(vLocal) - vec2(0.8);
        float board = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.086;
        float d = mix(disc, board, uBoard);
        float shade = smoothstep(0.34, -0.42, d);
        gl_FragColor = vec4(uShadow.rgb, shade * shade * uShadow.a);
      }
    `,
  });
}

export class WebGLPinView implements PinView {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(30, 1, 1, 14);
  private readonly sculpture = new Group();
  private readonly pins: InstancedMesh;
  private readonly motes: InstancedMesh;
  private readonly studio: WebGLRenderTarget;
  private readonly key: DirectionalLight;
  private readonly page: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly raycaster = new Raycaster();
  private readonly inverse = new Matrix4();
  private readonly ray = new Ray();
  private readonly point = new Vector3();
  private readonly ndc = new Vector2();
  private readonly euler = new Euler(0, 0, 0, 'ZYX');
  private width = 1;
  private height = 1;
  private amp = 0.3;
  private contextLost = false;

  constructor(canvas: HTMLCanvasElement, layout: PinLayout, quality: WebGLQuality) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;

    canvas.addEventListener('webglcontextlost', this.onContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored, false);

    this.studio = createStudio(this.renderer);
    this.scene.environment = this.studio.texture;
    this.scene.environmentIntensity = 0.7;

    const material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.02 });
    this.pins = new InstancedMesh(createPinGeometry(layout.pinRadius, quality.segments), material, layout.count);
    this.pins.instanceColor = new InstancedBufferAttribute(new Float32Array(layout.count * 3), 3);
    this.pins.instanceMatrix.setUsage(DynamicDrawUsage);
    this.pins.instanceColor.setUsage(DynamicDrawUsage);
    this.pins.castShadow = true;
    this.pins.receiveShadow = true;
    this.pins.frustumCulled = false;
    const matrices = this.pins.instanceMatrix.array;
    for (let i = 0; i < layout.count; i++) {
      matrices[i * 16] = matrices[i * 16 + 5] = matrices[i * 16 + 10] = matrices[i * 16 + 15] = 1;
    }

    // Loose pin heads drifting around the sculpture.
    this.motes = new InstancedMesh(
      new SphereGeometry(layout.pinRadius * 0.95, 10, 8),
      new MeshStandardMaterial({ roughness: 0.3, metalness: 0.04 }),
      quality.motes,
    );
    this.motes.instanceColor = new InstancedBufferAttribute(new Float32Array(quality.motes * 3), 3);
    this.motes.instanceMatrix.setUsage(DynamicDrawUsage);
    this.motes.frustumCulled = false;

    this.sculpture.add(this.pins);
    this.scene.add(this.sculpture, this.motes);

    this.key = new DirectionalLight(0xfff1dc, 3.5);
    this.key.position.copy(KEY_POSITION);
    this.key.castShadow = true;
    this.key.shadow.mapSize.setScalar(quality.shadowSize);
    this.key.shadow.radius = 3.6;
    this.key.shadow.bias = -0.0006;
    this.key.shadow.normalBias = 0.006;
    Object.assign(this.key.shadow.camera, { left: -1.45, right: 1.45, top: 1.45, bottom: -1.45, near: 2.5, far: 8 });

    const rim = new DirectionalLight(0xbfd9f2, 1.1);
    rim.position.set(3.4, -0.6, 1.8);
    this.scene.add(this.key, this.key.target, rim, new HemisphereLight(0xffe4cc, 0xa02a2a, 0.75));

    // The page itself catches a soft shadow, so the sculpture reads as floating above it.
    this.page = new Mesh(new PlaneGeometry(9, 9), createPageShadow());
    this.page.position.z = -1.25;
    this.page.renderOrder = -1;
    this.scene.add(this.page);

    this.camera.position.set(0, 0, CAMERA_DISTANCE);
  }

  private readonly onContextLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
  };

  private readonly onContextRestored = () => {
    this.contextLost = false;
    this.renderer.setClearColor(0x000000, 0);
  };

  resize(width: number, height: number, pixelRatio: number) {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    const cappedRatio = clamp(pixelRatio, 1, 1.5);
    this.renderer.setPixelRatio(cappedRatio);
    this.renderer.setSize(this.width, this.height, false);
  }

  /** Uploads textures and compiles shaders before the first visible frame. */
  async warm() {
    if (this.contextLost) return;
    await this.renderer.compileAsync(this.scene, this.camera);
  }

  private aim(pose: Pose) {
    const { camera, width, height } = this;
    const safeRadius = Math.max(1, pose.radius);
    camera.aspect = width / height;
    const rawFov = (2 * Math.atan(height / safeRadius / 2 / CAMERA_DISTANCE) * 180) / Math.PI;
    camera.fov = clamp(rawFov, 14, 75);
    camera.updateProjectionMatrix();
    // Shift the lens instead of the object: the sculpture keeps the same perspective wherever it sits.
    camera.setViewOffset(width, height, width / 2 - pose.x, height / 2 - pose.y, width, height);
    this.sculpture.quaternion.setFromEuler(this.euler.set(pose.tilt, pose.yaw, pose.roll, 'ZYX'));
    this.sculpture.updateMatrixWorld();
    this.page.material.uniforms.uInverse.value.copy(this.sculpture.matrixWorld).invert();
    camera.updateMatrixWorld();
  }

  render(sim: PinSimulation, pose: Pose, ramp: Ramp, time: number) {
    if (this.contextLost) return;
    this.amp = pose.amp;
    this.aim(pose);

    const matrices = this.pins.instanceMatrix.array;
    const colors = this.pins.instanceColor!.array;
    const { linear } = ramp;
    const { count } = sim.layout;

    for (let i = 0; i < count; i++) {
      const h = sim.height[i];
      const m = i * 16;
      matrices[m + 12] = sim.x[i];
      matrices[m + 13] = h * pose.amp + sim.lift[i];
      matrices[m + 14] = sim.z[i];
      const c = Math.max(0, Math.min(RAMP_SIZE - 1, Math.round(h * (RAMP_SIZE - 1)))) * 3;
      colors[i * 3] = linear[c];
      colors[i * 3 + 1] = linear[c + 1];
      colors[i * 3 + 2] = linear[c + 2];
    }
    this.pins.instanceMatrix.needsUpdate = true;
    this.pins.instanceColor!.needsUpdate = true;

    this.page.material.uniforms.uBoard.value = sim.morph;
    this.page.material.uniforms.uShadow.value.fromArray(ramp.shadow);
    this.drift(time, linear);
    this.renderer.render(this.scene, this.camera);
  }

  private drift(time: number, linear: Float32Array) {
    if (!this.motes.visible || this.motes.count === 0) return;
    const { array } = this.motes.instanceMatrix;
    const colors = this.motes.instanceColor!.array;
    for (let i = 0; i < this.motes.count; i++) {
      const s = i * 2.39996;
      const orbit = 1.05 + ((i * 0.618) % 1) * 0.18;
      const angle = s + time * (0.03 + ((i * 0.37) % 1) * 0.05);
      const size = 0.4 + ((i * 0.7548) % 1) * 1.15;
      const m = i * 16;
      array[m] = array[m + 5] = array[m + 10] = size;
      array[m + 15] = 1;
      array[m + 12] = Math.cos(angle) * orbit;
      array[m + 13] = Math.sin(angle) * orbit * 0.84 + Math.sin(time * 0.4 + s) * 0.05;
      array[m + 14] = Math.sin(s * 3 + time * 0.22) * 0.75;
      const c = Math.floor((0.35 + ((i * 0.618) % 1) * 0.6) * (RAMP_SIZE - 1)) * 3;
      colors[i * 3] = linear[c];
      colors[i * 3 + 1] = linear[c + 1];
      colors[i * 3 + 2] = linear[c + 2];
    }
    this.motes.instanceMatrix.needsUpdate = true;
    this.motes.instanceColor!.needsUpdate = true;
  }

  locate(x: number, y: number) {
    this.ndc.set((x / this.width) * 2 - 1, -(y / this.height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    this.inverse.copy(this.sculpture.matrixWorld).invert();
    this.ray.copy(this.raycaster.ray).applyMatrix4(this.inverse);
    const { origin, direction } = this.ray;
    if (Math.abs(direction.y) < 1e-4) return null;
    const t = (this.amp * 0.4 - origin.y) / direction.y;
    if (t < 0) return null;
    this.ray.at(t, this.point);
    return { x: this.point.x, z: this.point.z };
  }

  clear() {
    if (this.contextLost) return;
    this.renderer.clear();
  }

  /** Drops the shadow pass and the loose pins on machines that cannot keep up. */
  simplify() {
    this.key.castShadow = false;
    this.motes.visible = false;
  }

  dispose() {
    const canvas = this.renderer.domElement;
    canvas.removeEventListener('webglcontextlost', this.onContextLost, false);
    canvas.removeEventListener('webglcontextrestored', this.onContextRestored, false);
    for (const mesh of [this.pins, this.motes]) {
      mesh.geometry.dispose();
      (mesh.material as MeshStandardMaterial).dispose();
      mesh.dispose();
    }
    this.page.geometry.dispose();
    this.page.material.dispose();
    this.key.shadow.dispose();
    this.studio.dispose();
    this.renderer.dispose();
  }
}