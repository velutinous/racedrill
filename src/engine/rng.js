// Seeded pseudo-random numbers (sfc32 seeded through splitmix32). Small,
// fast and identical on every platform, so a seed always produces the same
// client-side schedule.

/** @param {number} seed */
function splitmix32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/** @param {number} seed @returns {() => number} uniform in [0, 1) */
export function createRng(seed) {
  const sm = splitmix32(seed);
  let a = sm(); let b = sm(); let c = sm(); let d = sm();
  return () => {
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) >>> 0;
    return t / 4294967296;
  };
}

/** Derive an independent seed for a named stream. @param {number} seed @param {string} label */
export function deriveSeed(seed, label) {
  let h = 2166136261 ^ (seed >>> 0);
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 16777619);
  return splitmix32(h >>> 0)();
}

/** @template T @param {T[]} xs @param {() => number} rng @returns {T[]} */
export function shuffle(xs, rng) {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export function randomSeed() { return Math.floor(Math.random() * 4294967296) >>> 0; }
