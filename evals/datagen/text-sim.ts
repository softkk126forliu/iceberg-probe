/** Small deterministic text helpers: similarity (dedup / leak detection), PII scan, seeded PRNG. */

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text: string): Set<string> {
  const t = normalize(text);
  const out = new Set<string>();
  if (t.length === 1) out.add(t);
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** Symmetric character-bigram Jaccard similarity in [0, 1]. */
export function jaccardSimilarity(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** Share of `needle`'s bigrams that also occur in `haystack` (asymmetric; used for leak detection). */
export function containment(needle: string, haystack: string): number {
  const N = bigrams(needle);
  const H = bigrams(haystack);
  if (N.size === 0) return 0;
  let hit = 0;
  for (const g of N) if (H.has(g)) hit += 1;
  return hit / N.size;
}

const PII_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['phone', /(?<!\d)1[3-9]\d{9}(?!\d)/],
  ['email', /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ['id_card', /(?<!\d)\d{17}[\dXx](?!\d)/],
  ['long_digits', /\d{8,}/],
];

/** Format-level PII only; real names / companies still require the human review step. */
export function findPii(text: string): string[] {
  return PII_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/** Mulberry32 — tiny seeded PRNG so slot sampling is reproducible. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
