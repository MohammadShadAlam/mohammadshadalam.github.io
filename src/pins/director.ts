import { gsap } from 'gsap';
import { createRamp, easeRamp, type RampName } from './ramps';
import { getRelief, type ReliefName } from './reliefs';
import type { PinSimulation } from './simulation';
import type { PinView, Pose } from './view';

export type StageName = 'hero' | 'about' | 'skills' | 'education' | 'contact';

interface StageSpec {
  relief: ReliefName;
  ramp: RampName;
  board: 0 | 1;
  /** Degrees. */
  tilt: number;
  yaw: number;
  roll: number;
  amp: number;
  /** Radians per second. */
  spin: number;
  /** Share of the stage box the disc fills. */
  fill: number;
}

const STAGES: Record<StageName, StageSpec> = {
  hero: { relief: 'bloom', ramp: 'heat', board: 0, tilt: 55, yaw: 0, roll: -11, amp: 0.42, spin: 0.07, fill: 0.96 },
  about: { relief: 'question', ramp: 'heat', board: 0, tilt: 62, yaw: -10, roll: 7, amp: 0.36, spin: -0.05, fill: 0.92 },
  skills: { relief: 'html5', ramp: 'ember', board: 1, tilt: 66, yaw: -14, roll: 2, amp: 0.3, spin: 0, fill: 0.94 },
  education: { relief: 'terraces', ramp: 'terrace', board: 0, tilt: 46, yaw: 0, roll: -5, amp: 0.72, spin: 0.05, fill: 0.92 },
  contact: { relief: 'at', ramp: 'ink', board: 0, tilt: 62, yaw: 9, roll: -8, amp: 0.34, spin: 0.05, fill: 0.94 },
};

const ORDER = Object.keys(STAGES) as StageName[];

/** Lettering reads better a little lower than the bloom. */
const HEIGHTS: Partial<Record<ReliefName, number>> = { msa: 0.3 };

const TAU = Math.PI * 2;
const rad = (degrees: number) => (degrees * Math.PI) / 180;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (v: number) => v * v * (3 - 2 * v);
const ease = (rate: number, delta: number) => 1 - Math.exp(-rate * delta);

interface Spot {
  name: StageName;
  x: number;
  y: number;
  radius: number;
}

export const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Where the flat disc sits while loading. The preloader draws its dots in the same place. */
export function introSpot(width: number, height: number) {
  return { x: width / 2, y: height * 0.45, radius: Math.min(width * 0.38, height * 0.29) };
}

/**
 * Moves one sculpture through the page.
 *
 * Every section reserves space for it with an empty "stage" box. Each frame the director reads
 * those boxes, works out which two the viewport sits between, and blends position, angle and
 * arrangement by scroll. Layout stays in CSS, so the sculpture lands correctly at any size.
 */
class PinDirector {
  /** 0 = flat disc in the middle of the screen, 1 = on its stage. Tweened once after loading. */
  readonly intro = { progress: 0 };
  /** 0 to 1, read by the preloader. */
  loaded = 0;

  private view: PinView | null = null;
  private sim: PinSimulation | null = null;
  private readonly stages = new Map<StageName, HTMLElement>();
  private readonly chosen: Partial<Record<StageName, ReliefName>> = {};
  private readonly ramp = createRamp('heat');
  private readonly pose: Pose = { x: 0, y: 0, radius: 1, tilt: rad(90), yaw: 0, roll: 0, amp: 0 };
  private readonly pointer = { x: 0, y: 0, active: false, movedAt: -1e4, leanX: 0, leanY: 0 };

  private width = 1;
  private height = 1;
  private ratio = 1;
  private current: ReliefName = 'msa';
  private heroClock = 0;
  private placed = false;
  private drawing = false;
  private still = false;
  private stillKey = '';
  private lastScroll = 0;
  private lastLead: StageName | null = null;
  private lean = 0;
  private amp = HEIGHTS.msa!;

  private loadTime = 0;
  private loadFrames = 0;
  private economy = 0;
  private onOverload: (() => void) | null = null;

  start(
    view: PinView,
    sim: PinSimulation,
    [width, height, ratio]: readonly [number, number, number],
    onOverload: (() => void) | null,
  ) {
    this.view = view;
    this.sim = sim;
    this.onOverload = onOverload;
    this.still = prefersReducedMotion();
    this.placed = false;
    this.stillKey = '';
    this.loadTime = 0;
    this.loadFrames = 0;
    this.economy = 0;
    this.current = 'msa';
    this.lastLead = null;
    this.lastScroll = window.scrollY;
    this.lean = 0;
    this.resize(width, height, ratio);
    window.addEventListener('pointermove', this.onPointer, { passive: true });
    window.addEventListener('pointerdown', this.onPress, { passive: true });
    window.addEventListener('touchmove', this.onTouch, { passive: true });
    window.addEventListener('touchend', this.onRelease, { passive: true });
    document.documentElement.addEventListener('pointerleave', this.onRelease);
    document.addEventListener('visibilitychange', this.onVisibility);
    gsap.ticker.add(this.frame);
  }

  stop() {
    gsap.ticker.remove(this.frame);
    window.removeEventListener('pointermove', this.onPointer);
    window.removeEventListener('pointerdown', this.onPress);
    window.removeEventListener('touchmove', this.onTouch);
    window.removeEventListener('touchend', this.onRelease);
    document.documentElement.removeEventListener('pointerleave', this.onRelease);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.view = null;
    this.sim = null;
  }

  private readonly onVisibility = () => {
    this.lastScroll = window.scrollY;
    this.lean = 0;
    this.pointer.leanX = 0;
    this.pointer.leanY = 0;
    if (document.visibilityState === 'visible') {
      this.placed = false;
      this.stillKey = '';
      this.loadTime = 0;
      this.loadFrames = 0;
    }
  };

  resize(width: number, height: number, ratio: number) {
    this.width = width;
    this.height = height;
    this.ratio = Math.min(ratio, [ratio, 1.25][this.economy] ?? 1);
    this.view?.resize(width, height, this.ratio);
    this.placed = false;
    this.stillKey = '';
  }

  addStage(name: StageName, element: HTMLElement) {
    this.stages.set(name, element);
    return () => {
      if (this.stages.get(name) === element) this.stages.delete(name);
    };
  }

  /** Changes what a section shows. Pass nothing to return to its default relief. */
  setRelief(stage: StageName, relief?: ReliefName) {
    this.chosen[stage] = relief;
  }

  private readonly onPointer = (event: PointerEvent) => {
    this.point(event.clientX, event.clientY);
  };

  private readonly onTouch = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (touch) this.point(touch.clientX, touch.clientY);
  };

  private readonly onPress = (event: PointerEvent) => {
    this.point(event.clientX, event.clientY);
    if (this.still || !this.drawing) return;
    const spot = this.view?.locate(event.clientX, event.clientY);
    if (spot && Math.hypot(spot.x, spot.z) < 1.1) this.sim?.ripple(spot.x, spot.z);
  };

  private readonly onRelease = () => {
    this.pointer.active = false;
  };

  private point(x: number, y: number) {
    this.pointer.x = x;
    this.pointer.y = y;
    this.pointer.active = true;
    this.pointer.movedAt = performance.now();
  }

  /** Finds the stage above and below the middle of the viewport and how far we are between them. */
  private resolve(): { a: Spot; b: Spot; t: number; scale: number } | null {
    const middle = this.height / 2;
    let above: Spot | null = null;
    let below: Spot | null = null;

    for (const name of ORDER) {
      const element = this.stages.get(name);
      if (!element) continue;
      const box = element.getBoundingClientRect();
      const spot: Spot = {
        name,
        x: box.left + box.width / 2,
        y: box.top + box.height / 2,
        radius: (Math.min(box.width, box.height) / 2) * STAGES[name].fill,
      };
      if (spot.y <= middle) above = spot;
      else {
        below = spot;
        break;
      }
    }

    if (!above || !below) {
      const only = above ?? below;
      return only && { a: only, b: only, t: 0, scale: 1 };
    }

    const gap = below.y - above.y;
    // The projects sit between two stages. Too far to bridge, so the sculpture leaves with the scroll.
    if (gap > this.height * 2.3) {
      const one = above.y + above.radius * 1.5 > 0 ? above : below;
      return { a: one, b: one, t: 0, scale: 1 };
    }

    const t = (middle - above.y) / gap;
    // Single-column layouts have text between the stages. Keep a small minimum scale so re-entry doesn't clear/flash.
    if (this.width < 1024) {
      const one = t < 0.5 ? above : below;
      const s = Math.max(0.15, smooth(clamp01((Math.abs(t - 0.5) - 0.02) / 0.16)));
      return { a: one, b: one, t: 0, scale: s };
    }
    return { a: above, b: below, t: smooth(clamp01((t - 0.2) / 0.6)), scale: 1 };
  }

  private choose(stage: StageName, delta: number): ReliefName {
    const picked = this.chosen[stage];
    if (picked) return picked;
    if (stage !== 'hero') return STAGES[stage].relief;
    if (this.still || this.intro.progress < 1) return 'msa';
    this.heroClock += delta;
    return this.heroClock % 13 < 3.2 ? 'msa' : 'bloom';
  }

  private readonly frame = (time: number, deltaMs: number) => {
    const { view, sim, pose, pointer } = this;
    if (!view || !sim) return;
    if (document.visibilityState === 'hidden') return;
    const target = this.resolve();
    if (!target) return;

    const delta = Math.min(Math.max(deltaMs, 0) / 1000, 0.05);
    const { a, b, t, scale } = target;
    const from = STAGES[a.name];
    const to = STAGES[b.name];
    const lead = t < 0.5 ? a.name : b.name;
    const spec = STAGES[lead];
    const arrived = this.intro.progress;
    const start = introSpot(this.width, this.height);

    const x = mix(start.x, mix(a.x, b.x, t), arrived);
    const y = mix(start.y, mix(a.y, b.y, t), arrived);
    const radius = mix(start.radius, mix(a.radius, b.radius, t) * scale, arrived);

    // Off screen: clear once, reset stale reverse-scroll state, then cost nothing.
    if (radius < 4 || y + radius * 1.5 < 0 || y - radius * 1.5 > this.height) {
      if (this.drawing) view.clear();
      this.drawing = false;
      this.placed = false;
      this.stillKey = '';
      this.current = 'msa';
      this.lastLead = null;
      this.lean = 0;
      sim.morph = 0;
      return;
    }

    const relief = this.choose(lead, delta);

    if (this.still) {
      this.drawStill(x, y, radius, relief, spec, t, from, to, time);
      return;
    }

    const wasPlaced = this.placed;
    const stageChanged = this.lastLead !== null && this.lastLead !== lead;
    this.lastLead = lead;

    const follow = wasPlaced && arrived === 1 ? ease(15, delta) : 1;
    pose.x += (x - pose.x) * follow;
    pose.y += (y - pose.y) * follow;
    pose.radius += (radius - pose.radius) * follow;
    this.placed = true;

    // Lean towards the cursor, and softly into the scroll (clamped to prevent reverse-fling spikes).
    const lean = ease(4, delta);
    pointer.leanX += ((pointer.active ? pointer.x / this.width - 0.5 : 0) - pointer.leanX) * lean;
    pointer.leanY += ((pointer.active ? pointer.y / this.height - 0.5 : 0) - pointer.leanY) * lean;
    const scroll = window.scrollY;
    const rawVelocity = (scroll - this.lastScroll) / Math.max(delta, 1 / 120) / this.height;
    this.lastScroll = scroll;
    const clampedVelocity = Math.max(-0.65, Math.min(0.65, rawVelocity * 0.35));
    this.lean += (clampedVelocity - this.lean) * ease(6, delta);

    pose.tilt = mix(rad(90), rad(mix(from.tilt, to.tilt, t)) + pointer.leanY * 0.22 - this.lean * 0.16, arrived);
    pose.yaw = (rad(mix(from.yaw, to.yaw, t)) + pointer.leanX * 0.3 + Math.sin(time * 0.35) * 0.035) * arrived;
    pose.roll = (rad(mix(from.roll, to.roll, t)) + Math.sin(time * 0.27 + 1) * 0.02) * arrived;
    this.amp += ((HEIGHTS[relief] ?? mix(from.amp, to.amp, t)) - this.amp) * ease(4, delta);
    pose.amp = this.amp * clamp01(arrived * 1.25);

    easeRamp(this.ramp, spec.ramp, ease(5, delta));

    const fastReverseJump = stageChanged && Math.abs(rawVelocity) > 1.8;
    if (relief !== this.current || !wasPlaced || fastReverseJump) {
      this.current = relief;
      const immediate = !wasPlaced || fastReverseJump;
      sim.show(getRelief(relief), 0, 0, immediate);
      if (!wasPlaced) sim.settle(time);
    }

    sim.morph = mix(from.board, to.board, t);
    if (spec.board) {
      // Square up before the pins settle into the grid.
      const upright = Math.round(sim.spin / TAU) * TAU;
      sim.spin += (upright - sim.spin) * ease(3.5, delta);
    } else {
      sim.spin += spec.spin * delta * arrived;
    }

    this.press(sim, view, time, delta);
    sim.step(delta, time);
    view.render(sim, pose, this.ramp, time);
    this.drawing = true;
    this.loaded = 1;
    this.measure(deltaMs);
  };

  /** Raises the pins under the cursor. Left alone, a slow phantom cursor keeps the bloom alive. */
  private press(sim: PinSimulation, view: PinView, time: number, delta: number) {
    const { pointer } = this;
    let power = 0;
    if (this.intro.progress === 1) {
      const idle = performance.now() - pointer.movedAt > 2600;
      const spot = pointer.active && !idle ? view.locate(pointer.x, pointer.y) : null;
      if (spot && Math.hypot(spot.x, spot.z) < 1.2) {
        const chase = sim.pointer.power < 0.05 ? 1 : ease(18, delta);
        sim.pointer.x += (spot.x - sim.pointer.x) * chase;
        sim.pointer.z += (spot.z - sim.pointer.z) * chase;
        power = 1;
      } else if (idle && this.current === 'bloom') {
        const chase = ease(3, delta);
        sim.pointer.x += (Math.cos(time * 0.62) * 0.62 - sim.pointer.x) * chase;
        sim.pointer.z += (Math.sin(time * 0.93) * 0.5 - sim.pointer.z) * chase;
        power = 0.62;
      }
    }
    sim.pointer.power += (power - sim.pointer.power) * ease(power ? 9 : 5, delta);
  }

  /** Reduced motion: one settled frame per position, no loops, no springs. */
  private drawStill(
    x: number,
    y: number,
    radius: number,
    relief: ReliefName,
    spec: StageSpec,
    t: number,
    from: StageSpec,
    to: StageSpec,
    time: number,
  ) {
    const { view, sim, pose } = this;
    if (!view || !sim) return;
    const board = Math.round(t < 0.5 ? from.board : to.board);
    const key = [relief, board, x.toFixed(0), y.toFixed(0), radius.toFixed(0)].join();
    if (key === this.stillKey) return;
    this.stillKey = key;
    const arrived = this.intro.progress;
    Object.assign(pose, {
      x,
      y,
      radius,
      tilt: mix(rad(90), rad(spec.tilt), arrived),
      yaw: rad(spec.yaw) * arrived,
      roll: rad(spec.roll) * arrived,
      amp: spec.amp * arrived,
    });
    easeRamp(this.ramp, spec.ramp, 1);
    if (relief !== this.current || sim.morph !== board || !this.drawing) {
      this.current = relief;
      sim.morph = board;
      sim.spin = 0;
      sim.show(getRelief(relief), 0, 0, true);
      sim.settle(4);
    }
    view.render(sim, pose, this.ramp, time);
    this.drawing = true;
    this.loaded = 1;
  }

  /**
   * Steps quality down when frames run long: resolution, then shadows and motes, then the 2D renderer.
   * Judged on wall time, so a very slow machine is helped within seconds.
   */
  private measure(deltaMs: number) {
    if (this.intro.progress < 1 || deltaMs > 1500) return;
    this.loadTime += deltaMs;
    this.loadFrames++;
    if (this.loadFrames < 60 && this.loadTime < 1600) return;
    const average = this.loadTime / this.loadFrames;
    this.loadTime = 0;
    this.loadFrames = 0;
    if (average < 38) return;
    if (this.economy >= 2) return;
    this.economy++;
    if (this.economy === 1) this.view?.resize(this.width, this.height, (this.ratio = Math.min(1.25, this.ratio)));
    if (this.economy === 2) {
      this.view?.resize(this.width, this.height, (this.ratio = 1));
      this.view?.simplify();
    }
    if (this.economy > 2 && average > 48) this.onOverload?.();
  }
}

export const pins = new PinDirector();