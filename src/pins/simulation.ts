import type { PinLayout } from './layout';
import type { Relief } from './reliefs';

interface Ripple {
  x: number;
  z: number;
  age: number;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (v: number) => v * v * (3 - 2 * v);

const STIFFNESS = 165;
const DAMPING = 16;
const POINTER_REACH = 0.62;

/**
 * Every pin is a small spring that chases its target height. The simulation knows
 * nothing about rendering, so WebGL and the 2D fallback share the same behaviour.
 */
export class PinSimulation {
  readonly layout: PinLayout;
  readonly x: Float32Array;
  readonly z: Float32Array;
  readonly height: Float32Array;
  /** Extra lift while a pin travels between the disc and the board. */
  readonly lift: Float32Array;

  /** 0 = disc, 1 = board. */
  morph = 0;
  /** Rotation of the disc under the relief, in radians. */
  spin = 0;
  readonly pointer = { x: 0, z: 0, power: 0 };

  private readonly velocity: Float32Array;
  private readonly seed: Float32Array;
  private readonly ripples: Ripple[] = [];
  private from: Relief;
  private to: Relief;
  private wipe = 1;
  private wipeX = 0;
  private wipeZ = 0;

  constructor(layout: PinLayout, relief: Relief) {
    const { count } = layout;
    this.layout = layout;
    this.x = new Float32Array(count);
    this.z = new Float32Array(count);
    this.height = new Float32Array(count);
    this.lift = new Float32Array(count);
    this.velocity = new Float32Array(count);
    this.seed = Float32Array.from({ length: count }, (_, i) => {
      const s = Math.sin(i * 127.1) * 43758.5453;
      return s - Math.floor(s);
    });
    this.from = relief;
    this.to = relief;
  }

  /** Swaps the relief with a wave that starts at the given point, or snaps immediately on re-entry. */
  show(relief: Relief, x = 0, z = 0, immediate = false) {
    if (relief === this.to && !immediate) return;
    if (immediate) {
      this.from = relief;
      this.to = relief;
      this.wipe = 1;
      this.ripples.length = 0;
      this.velocity.fill(0);
      return;
    }
    this.from = this.wipe > 0.5 ? this.to : this.from;
    this.to = relief;
    this.wipe = 0;
    this.wipeX = x;
    this.wipeZ = z;
  }

  ripple(x: number, z: number) {
    if (this.ripples.length >= 3) this.ripples.shift();
    this.ripples.push({ x, z, age: 0 });
  }

  step(delta: number, time: number) {
    const steps = delta > 1 / 45 ? 2 : 1;
    const dt = Math.min(delta, 1 / 20) / steps;
    for (let i = 0; i < steps; i++) this.integrate(dt, time);
  }

  /** Jumps straight to rest. Used for reduced motion and reverse-scroll re-entry. */
  settle(time: number) {
    this.from = this.to;
    this.wipe = 1;
    this.ripples.length = 0;
    this.velocity.fill(0);
    for (let i = 0; i < 60; i++) this.integrate(1 / 30, time);
    this.velocity.fill(0);
  }

  private integrate(dt: number, time: number) {
    const { count, disc, board } = this.layout;
    const { x: px, z: pz, power } = this.pointer;
    const cos = Math.cos(this.spin);
    const sin = Math.sin(this.spin);
    const damping = Math.exp(-DAMPING * dt);

    this.wipe = Math.min(1, this.wipe + dt / 0.72);
    for (let r = this.ripples.length - 1; r >= 0; r--) {
      this.ripples[r].age += dt;
      if (this.ripples[r].age > 2.2) this.ripples.splice(r, 1);
    }

    for (let i = 0; i < count; i++) {
      const dx = disc[i * 2];
      const dz = disc[i * 2 + 1];
      let x = dx * cos - dz * sin;
      let z = dx * sin + dz * cos;
      let lift = 0;

      if (this.morph > 0) {
        const m = smooth(clamp01(this.morph * 1.7 - this.seed[i] * 0.7));
        x += (board[i * 2] - x) * m;
        z += (board[i * 2 + 1] - z) * m;
        lift = m * (1 - m) * (0.5 + this.seed[i] * 2.4);
      }

      let target = this.to.sample(x, z, time);

      if (this.wipe < 1) {
        const wx = x - this.wipeX;
        const wz = z - this.wipeZ;
        const w = smooth(clamp01(this.wipe * 2.5 - Math.sqrt(wx * wx + wz * wz) * 0.72));
        const before = this.from.sample(x, z, time);
        target = before + (target - before) * w + w * (1 - w) * 0.9;
      }

      if (power > 0.002) {
        const ox = x - px;
        const oz = z - pz;
        const d2 = ox * ox + oz * oz;
        if (d2 < POINTER_REACH) target += power * 0.92 * Math.exp(-d2 * 24);
      }

      for (const ripple of this.ripples) {
        const ox = x - ripple.x;
        const oz = z - ripple.z;
        const phase = Math.sqrt(ox * ox + oz * oz) - ripple.age * 1.15;
        target += Math.exp(-phase * phase * 70) * Math.cos(phase * 14) * Math.exp(-ripple.age * 1.5) * 0.85;
      }

      const v = (this.velocity[i] + (target - this.height[i]) * STIFFNESS * dt) * damping;
      this.velocity[i] = v;
      this.height[i] += v * dt;
      this.x[i] = x;
      this.z[i] = z;
      this.lift[i] = lift;
    }
  }
}