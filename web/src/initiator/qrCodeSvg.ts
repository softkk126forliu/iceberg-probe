/**
 * Zero-dependency, 100% offline ISO/IEC 18004 QR Code Matrix & SVG Path Encoder.
 *
 * Security invariant (§3, §5.3):
 *  - Encodes short-link URLs locally inside browser JavaScript (Byte mode, ECC Level L, Versions 1–10).
 *  - ZERO external network calls, ZERO third-party QR APIs, ZERO npm dependencies — plaintext
 *    short-link tokens never leave the user's browser.
 */

interface VersionSpec {
  version: number;
  totalDataCodewords: number;
  eccCodewordsPerBlock: number;
  blockDataLengths: readonly number[];
  alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 9 & Annex E (ECC Level L, Versions 1..10, up to 271 UTF-8 bytes)
const VERSION_SPECS_L: readonly VersionSpec[] = [
  { version: 1, totalDataCodewords: 19, eccCodewordsPerBlock: 7, blockDataLengths: [19], alignmentCenters: [] },
  { version: 2, totalDataCodewords: 34, eccCodewordsPerBlock: 10, blockDataLengths: [34], alignmentCenters: [6, 18] },
  { version: 3, totalDataCodewords: 55, eccCodewordsPerBlock: 15, blockDataLengths: [55], alignmentCenters: [6, 22] },
  { version: 4, totalDataCodewords: 80, eccCodewordsPerBlock: 20, blockDataLengths: [80], alignmentCenters: [6, 26] },
  { version: 5, totalDataCodewords: 108, eccCodewordsPerBlock: 26, blockDataLengths: [108], alignmentCenters: [6, 30] },
  { version: 6, totalDataCodewords: 136, eccCodewordsPerBlock: 18, blockDataLengths: [68, 68], alignmentCenters: [6, 34] },
  { version: 7, totalDataCodewords: 156, eccCodewordsPerBlock: 20, blockDataLengths: [78, 78], alignmentCenters: [6, 22, 38] },
  { version: 8, totalDataCodewords: 194, eccCodewordsPerBlock: 24, blockDataLengths: [97, 97], alignmentCenters: [6, 24, 42] },
  { version: 9, totalDataCodewords: 232, eccCodewordsPerBlock: 30, blockDataLengths: [116, 116], alignmentCenters: [6, 26, 46] },
  { version: 10, totalDataCodewords: 274, eccCodewordsPerBlock: 18, blockDataLengths: [68, 68, 69, 69], alignmentCenters: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGaloisField() {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function buildGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function computeReedSolomonRemainder(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = buildGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j += 1) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS_L) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBits = spec.totalDataCodewords * 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= capacityBits) {
      return spec;
    }
  }
  throw new Error('QR payload exceeds supported Version 10 capacity (271 UTF-8 bytes)');
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const capacityBits = spec.totalDataCodewords * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminator);

  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(spec.totalDataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) {
      val = (val << 1) | bits[i + j]!;
    }
    out[byteIdx] = val;
    byteIdx += 1;
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < spec.totalDataCodewords) {
    out[byteIdx] = padBytes[padIdx % 2]!;
    byteIdx += 1;
    padIdx += 1;
  }

  return out;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const len of spec.blockDataLengths) {
    const slice = dataCodewords.subarray(offset, offset + len);
    dataBlocks.push(slice);
    eccBlocks.push(computeReedSolomonRemainder(slice, spec.eccCodewordsPerBlock));
    offset += len;
    if (len > maxDataLen) maxDataLen = len;
  }

  const result: number[] = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.eccCodewordsPerBlock; i += 1) {
    for (const ecc of eccBlocks) {
      result.push(ecc[i]!);
    }
  }

  return Uint8Array.from(result);
}

function computeFormatBits(mask: number): number {
  // ECC Level L indicator = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function applyMaskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

function scorePenalty(modules: readonly (readonly boolean[])[]): number {
  const n = modules.length;
  let score = 0;

  // Rule 1: runs of >= 5 identical modules in rows and cols
  for (let r = 0; r < n; r += 1) {
    let runColor = modules[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      const cur = modules[r]![c]!;
      if (cur === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = cur;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  for (let c = 0; c < n; c += 1) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      const cur = modules[r]![c]!;
      if (cur === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = cur;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of identical color
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const v = modules[r]![c]!;
      if (
        v === modules[r]![c + 1] &&
        v === modules[r + 1]![c] &&
        v === modules[r + 1]![c + 1]
      ) {
        score += 3;
      }
    }
  }

  return score;
}

/** ISO/IEC 18004 §7.3.7 mandatory minimum quiet-zone width around QR symbol (4 modules). */
export const QR_QUIET_ZONE_MODULES = 4;

export interface QrMatrixResult {
  version: number;
  size: number;
  quietZone: number;
  modules: boolean[][];
  svgPath: string;
  viewBoxSize: number;
}

export function encodeQrMatrix(
  text: string,
  quietZone: number = QR_QUIET_ZONE_MODULES,
): QrMatrixResult {
  const payloadBytes = new TextEncoder().encode(text);
  const spec = selectVersion(payloadBytes.length);
  const size = 17 + spec.version * 4;

  const baseModules: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const setFunctionModule = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunctionModule(r, c, inOuter && (onBorder || inCenter));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunctionModule(6, i, i % 2 === 0);
    setFunctionModule(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = centers[i]!;
      const cc = centers[j]!;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunctionModule(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info modules & dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunctionModule(8, i, false);
      setFunctionModule(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i += 1) {
    setFunctionModule(size - 1 - i, 8, false);
  }
  setFunctionModule(size - 8, 8, true);

  // Version info for v >= 7
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(b, a, bit);
      setFunctionModule(a, b, bit);
    }
  }

  // Place interleaved data + ECC bits in zig-zag columns
  const dataCodewords = encodeDataCodewords(payloadBytes, spec);
  const allCodewords = interleaveBlocks(dataCodewords, spec);

  let bitIndex = 0;
  const totalBits = allCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (!isFunction[r]![c]) {
          let dark = false;
          if (bitIndex < totalBits) {
            const byteVal = allCodewords[bitIndex >>> 3]!;
            dark = ((byteVal >>> (7 - (bitIndex & 7))) & 1) === 1;
            bitIndex += 1;
          }
          baseModules[r]![c] = dark;
        }
      }
    }
  }

  const writeFormatBits = (grid: boolean[][], mask: number) => {
    const bits = computeFormatBits(mask);
    for (let i = 0; i <= 5; i += 1) grid[8]![i] = ((bits >>> i) & 1) === 1;
    grid[8]![7] = ((bits >>> 6) & 1) === 1;
    grid[8]![8] = ((bits >>> 7) & 1) === 1;
    grid[7]![8] = ((bits >>> 8) & 1) === 1;
    for (let i = 9; i < 15; i += 1) grid[14 - i]![8] = ((bits >>> i) & 1) === 1;

    for (let i = 0; i < 8; i += 1) grid[8]![size - 1 - i] = ((bits >>> i) & 1) === 1;
    for (let i = 8; i < 15; i += 1) grid[size - 15 + i]![8] = ((bits >>> i) & 1) === 1;
    grid[size - 8]![8] = true;
  };

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestGrid: boolean[][] = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (!isFunction[r]![c] && applyMaskBit(mask, r, c) ? !val : val)),
    );
    writeFormatBits(candidate, mask);
    const penalty = scorePenalty(candidate);
    if (penalty < bestScore) {
      bestScore = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }
  void bestMask;

  const pathParts: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (bestGrid[r]![c]) {
        pathParts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }

  return {
    version: spec.version,
    size,
    quietZone,
    modules: bestGrid,
    svgPath: pathParts.join(''),
    viewBoxSize: size + quietZone * 2,
  };
}

/**
 * Shared helper used by `OneTimeLinkModal` so UI and unit tests strictly share
 * `QR_QUIET_ZONE_MODULES` (4 modules) with zero magic numbers.
 */
export function buildModalQrCode(respondentUrl: string): QrMatrixResult {
  return encodeQrMatrix(respondentUrl, QR_QUIET_ZONE_MODULES);
}
