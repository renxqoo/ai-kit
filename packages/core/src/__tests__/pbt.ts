/** Deterministic, zero-dependency property-based test runner (Mulberry32 PRNG). */
export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  bool(): boolean;
  pick<T>(items: readonly T[]): T;
  string(alphabet: string, minLen: number, maxLen: number): string;
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1));
    },
    bool(): boolean {
      return next() < 0.5;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    string(alphabet: string, minLen: number, maxLen: number): string {
      const len = minLen + Math.floor(next() * (maxLen - minLen + 1));
      let out = "";
      for (let i = 0; i < len; i++) {
        out += alphabet[Math.floor(next() * alphabet.length)]!;
      }
      return out;
    },
  };
}

export async function forAll(
  options: { runs?: number; seed?: number },
  property: (rng: Rng, iteration: number) => Promise<void> | void,
): Promise<void> {
  const runs = options.runs ?? 50;
  const seed = options.seed ?? 0x5f3759df;
  const rng = createRng(seed);
  for (let i = 0; i < runs; i++) {
    try {
      await property(rng, i);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Property failed on iteration ${i} (seed=${seed}): ${msg}`, { cause: error });
    }
  }
}
