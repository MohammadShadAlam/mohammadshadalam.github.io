import { createLayout, type PinLayout } from './layout';

/** Phones and tablets get fewer pins, simpler geometry and a smaller shadow map. */
export const isCompact = () =>
  window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 820;

export function getQuality() {
  const compact = isCompact();
  return {
    segments: compact ? 8 : 10,
    shadowSize: compact ? 1024 : 2048,
    motes: compact ? 22 : 46,
    maxPixelRatio: 1.75,
  };
}

const layouts = new Map<number, PinLayout>();

export function getLayout(side = isCompact() ? 42 : 51): PinLayout {
  let layout = layouts.get(side);
  if (!layout) {
    layout = createLayout(side);
    layouts.set(side, layout);
  }
  return layout;
}

/** Text reliefs need the typeface. Never wait long for it. */
export function loadTypeface(): Promise<unknown> {
  const wait = new Promise((resolve) => setTimeout(resolve, 1500));
  const load = document.fonts?.load('800 100px "Anek Latin"', 'MSA</>@?') ?? Promise.resolve();
  return Promise.race([load.catch(() => undefined), wait]);
}
