// Pre-baked 2D tileable textures for Phase 1 NPR shader optimization (方案一).
// All generators use deterministic integer hashes (zero Math.random()), so every
// run produces bit-identical textures.
//
// UV scale contract shared with shaders/surface.ts, shaders/season.ts, and shaders/composite.ts:
//   paper    (256x256): R = high-freq tooth + diagonal fibres + dark flecks at `fc / 256.0`
//                           (centered at 0.5, scale 0.25 -> (r - 0.5) * 0.25)
//                       G = low-freq paper mottling at `fc / 1024.0` (11 + 33 cycles per 1024 CSS px,
//                           matching 0.011 + 0.032; centered at 0.5, scale 0.10 -> (g - 0.5) * 0.10)
//                       B = uncorrelated 16x16 smooth periodic noise, A = 255
//   noise2D  (256x256): 4 uncorrelated channels of 32x32 periodic cubic-Hermite value noise
//                       sampled at `p / 32.0` to match `n2(p)` frequency and smoothness
//   hatchTAM (256x256): contrast-preserving mipmapped Tonal Art Map (Praun et al. 2001),
//                       levels 0..8 (256 -> 1). Mip 0 has 32 primary strokes (8 texels/stroke),
//                       halving per mip down to mip 5. R = light, G = medium (>= R), B = dark (>= G),
//                       A = perpendicular cross-hatch (24 strokes at mip 0, ~1/1.33 of primary).
//                       Shader samples `vec2(along, across) * 2.0` with
//                       `bias = log2(max(uHatchSpacing * (PX / max(CSS, 1e-3)), 1.0) / 8.0)`.
//   cobble   (256x256): 16x16 periodic Voronoi cobbles matching `pat 14`'s `5.0` stones/unit
//                       when sampled at `(top ? vW.xz : wall) * (5.0 / 16.0)`.
//                       R = seam/groove mask, G = per-stone tone (0..255 -> 0.88..1.12 or 0.94..1.06),
//                       B = per-stone id hash (0..255), A = 255.

import * as THREE from 'three';

export const BAKED_TEX_SIZE = 256;
export const NOISE2D_PERIOD = 32;
export const COBBLE_CELLS = 16;
export const HATCH_TAM_BASE_STROKES = 32;
export const PAPER_HF_TILE_PX = 256;
export const PAPER_MOTT_TILE_PX = 1024;
export const BAKED_ANISOTROPY = 4;

export interface BakedTextures {
  readonly paper: THREE.DataTexture;
  readonly noise2D: THREE.DataTexture;
  readonly hatchTAM: THREE.DataTexture;
  readonly cobble: THREE.DataTexture;
  dispose(): void;
}

/** Deterministic 2D integer hash returning [0, 1). Zero Math.random(). */
function hash2i(ix: number, iy: number, seed: number): number {
  let h =
    Math.imul(ix | 0, 0x27d4eb2d) ^
    Math.imul(iy | 0, 0x165667b1) ^
    Math.imul(seed | 0, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function wrap(i: number, period: number): number {
  const m = i % period;
  return m < 0 ? m + period : m;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function toByte(v: number): number {
  return Math.round(clamp01(v) * 255);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Precomputed periodic lattice for fast smooth cubic-Hermite value noise. */
function makeLattice(px: number, py: number, seed: number): Float32Array {
  const grid = new Float32Array(px * py);
  for (let y = 0; y < py; y++) {
    for (let x = 0; x < px; x++) {
      grid[y * px + x] = hash2i(x, y, seed);
    }
  }
  return grid;
}

/** Balanced periodic lattice for coarse TAM mips so small grids never collapse to all-blank or all-solid. */
function makeBalancedLattice(px: number, py: number, seed: number): Float32Array {
  const grid = makeLattice(px, py, seed);
  if (grid.length <= 8 && grid.length > 1) {
    let lo = 1;
    let hi = 0;
    for (let i = 0; i < grid.length; i++) {
      const v = grid[i]!;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const span = hi - lo;
    for (let i = 0; i < grid.length; i++) {
      grid[i] = span > 1e-4 ? 0.15 + ((grid[i]! - lo) / span) * 0.7 : i % 2 === 0 ? 0.25 : 0.75;
    }
  }
  return grid;
}

/** Evaluates periodic cubic-Hermite value noise on a precomputed (px x py) lattice. */
function sampleLattice(grid: Float32Array, px: number, py: number, x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const x0 = wrap(ix, px);
  const x1 = x0 + 1 === px ? 0 : x0 + 1;
  const y0 = wrap(iy, py);
  const y1 = y0 + 1 === py ? 0 : y0 + 1;
  const row0 = y0 * px;
  const row1 = y1 * px;
  const a = grid[row0 + x0]!;
  const b = grid[row0 + x1]!;
  const c = grid[row1 + x0]!;
  const d = grid[row1 + x1]!;
  const ab = a + (b - a) * sx;
  const cd = c + (d - c) * sx;
  return ab + (cd - ab) * sy;
}

/** Bilinear periodic sample of a float grid of size (S x S). */
function samplePeriodicGrid(grid: Float32Array, size: number, x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const x0 = wrap(ix, size);
  const x1 = x0 + 1 === size ? 0 : x0 + 1;
  const y0 = wrap(iy, size);
  const y1 = y0 + 1 === size ? 0 : y0 + 1;
  const r0 = y0 * size;
  const r1 = y1 * size;
  const ab = grid[r0 + x0]! + (grid[r0 + x1]! - grid[r0 + x0]!) * fx;
  const cd = grid[r1 + x0]! + (grid[r1 + x1]! - grid[r1 + x0]!) * fx;
  return ab + (cd - ab) * fy;
}

function buildPaperTexture(): THREE.DataTexture {
  const S = BAKED_TEX_SIZE;
  const data = new Uint8Array(S * S * 4);

  // Base white noise in [-0.5, 0.5] for anisotropic diagonal paper fibres.
  const fibreSrc = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      fibreSrc[y * S + x] = hash2i(x, y, 1001) - 0.5;
    }
  }

  // Short diagonal fibre direction matching composite.ts:
  // slow axis perpendicular to (-0.25, 0.90) -> normalize(0.90, 0.25) ~= (0.9635, 0.2676).
  const dirX = 0.96352;
  const dirY = 0.26764;
  const halfLen = 6;
  const weights: number[] = [];
  let sumSq = 0;
  for (let t = -halfLen; t <= halfLen; t++) {
    const w = 0.5 * (1 + Math.cos((Math.PI * t) / (halfLen + 1)));
    weights.push(w);
    sumSq += w * w;
  }
  // Match variance of 2D value noise n2 (~0.19 std vs uniform[-0.5, 0.5] std 0.2887).
  const fibreGain = 0.66 / Math.sqrt(sumSq);

  // Low-frequency mottling lattices (sampled at fc / 1024.0 -> 11/1024 ~= 0.0107, 33/1024 ~= 0.0322).
  const mott11 = makeLattice(11, 11, 2003);
  const mott33 = makeLattice(33, 33, 2007);
  const extra16 = makeLattice(16, 16, 2011);

  for (let y = 0; y < S; y++) {
    const v = (y + 0.5) / S;
    const fy2 = y >> 1;
    for (let x = 0; x < S; x++) {
      const u = (x + 0.5) / S;

      // High-freq per-pixel tooth (slightly boosted 1.1x to offset bilinear smoothing at DPR > 1).
      const speck = hash2i(x, y, 1009) - 0.5;

      // Diagonal fibre streak (strictly periodic on 256x256 torus).
      let acc = 0;
      for (let k = 0, t = -halfLen; t <= halfLen; t++, k++) {
        acc += samplePeriodicGrid(fibreSrc, S, x + t * dirX, y + t * dirY) * weights[k]!;
      }
      const fibre = Math.max(-0.5, Math.min(0.5, acc * fibreGain));

      // Rare 2x2 CSS-pixel dark flecks (probability 0.0035, matching composite.ts step(0.9965, ...)).
      const fleck = hash2i(x >> 1, fy2, 1013) >= 0.9965 ? 1 : 0;

      // Encode hf into R centered at 0.5 with span +-0.125 -> shader decodes (r - 0.5) * 0.25.
      const hf = speck * 0.055 + fibre * 0.04 - fleck * 0.06;
      const r = 0.5 + hf / 0.25;

      // Low-freq mottling: range [-0.8, +0.8], encoded as 0.5 + mott * 0.5 -> shader decodes (g - 0.5) * 0.10.
      const mott =
        sampleLattice(mott11, 11, 11, u * 11, v * 11) -
        0.5 +
        0.6 * (sampleLattice(mott33, 33, 33, u * 33, v * 33) - 0.5);
      const g = 0.5 + mott * 0.5;

      // Uncorrelated smooth noise in B, opaque 255 in A.
      const b = sampleLattice(extra16, 16, 16, u * 16, v * 16);

      const idx = (y * S + x) * 4;
      data[idx] = toByte(r);
      data[idx + 1] = toByte(g);
      data[idx + 2] = toByte(b);
      data[idx + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

function buildNoise2DTexture(): THREE.DataTexture {
  const S = BAKED_TEX_SIZE;
  const P = NOISE2D_PERIOD;
  const data = new Uint8Array(S * S * 4);

  const lR = makeLattice(P, P, 3001);
  const lG = makeLattice(P, P, 3011);
  const lB = makeLattice(P, P, 3023);
  const lA = makeLattice(P, P, 3037);

  for (let y = 0; y < S; y++) {
    const py = ((y + 0.5) / S) * P;
    for (let x = 0; x < S; x++) {
      const px = ((x + 0.5) / S) * P;
      const idx = (y * S + x) * 4;
      data[idx] = toByte(sampleLattice(lR, P, P, px, py));
      data[idx + 1] = toByte(sampleLattice(lG, P, P, px, py));
      data[idx + 2] = toByte(sampleLattice(lB, P, P, px, py));
      data[idx + 3] = toByte(sampleLattice(lA, P, P, px, py));
    }
  }

  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

interface MipLevel {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Synthesizes one contrast-preserving Tonal Art Map mip level directly at its resolution. */
function buildHatchTamMip(size: number, primaryStrokes: number, crossStrokes: number): MipLevel {
  const data = new Uint8Array(size * size * 4);

  // Wobble frequency ~0.125-0.18 per stroke spacing, strictly periodic on integer counts (>= 2 so coarse mips still wobble).
  const wobP = Math.max(2, primaryStrokes >> 3);
  const wobC = Math.max(2, crossStrokes >> 3);
  // Lifted-stroke patch frequency (~0.25 along stroke, >= 2 so coarse mips keep lifted variation).
  const liftAlongP = Math.max(2, Math.round(primaryStrokes * 0.25));
  const liftAcrossP = primaryStrokes;
  const liftAlongC = Math.max(2, Math.round(crossStrokes * 0.25));
  const liftAcrossC = crossStrokes;

  const wobGridP = makeBalancedLattice(wobP, wobP, 4001);
  const liftGridP = makeBalancedLattice(liftAlongP, liftAcrossP, 4019);
  const wobGridC = makeBalancedLattice(wobC, wobC, 4049);
  const liftGridC = makeBalancedLattice(liftAlongC, liftAcrossC, 4073);

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;

      // Primary strokes run along u, spaced along v.
      // Strokes sit at integer values of v * N (0, 1/N, 2/N, ...) so every stroke at mip L
      // stays at the exact same UV position in mip L-1 while new strokes fade in between them.
      const wob = (sampleLattice(wobGridP, wobP, wobP, u * wobP, v * wobP) - 0.5) * 0.85;
      const hv = v * primaryStrokes + wob;
      const fv = hv - Math.floor(hv);
      const dP = 0.5 - Math.abs(fv - 0.5); // 0 at stroke center, 0.5 midway between strokes
      const stroke = 1 - smoothstep(0.14, 0.36, dP);

      const lifted = sampleLattice(
        liftGridP,
        liftAlongP,
        liftAcrossP,
        u * liftAlongP,
        hv * (liftAcrossP / primaryStrokes),
      );

      // Nested tonal channels: R (sparse light) <= G (medium, matches original) <= B (dense dark).
      const rVal = stroke * smoothstep(0.38, 0.68, lifted);
      const gVal = Math.max(rVal, stroke * smoothstep(0.3, 0.62, lifted));
      const bVal = Math.max(gVal, stroke * smoothstep(0.2, 0.52, lifted));

      // Cross-hatch strokes run along v, spaced along u (perpendicular, ~0.75x frequency).
      const wobX = (sampleLattice(wobGridC, wobC, wobC, v * wobC, u * wobC) - 0.5) * 0.85;
      const hu = u * crossStrokes + wobX;
      const fu = hu - Math.floor(hu);
      const dC = 0.5 - Math.abs(fu - 0.5);
      const strokeC = 1 - smoothstep(0.14, 0.36, dC);
      const liftedC = sampleLattice(
        liftGridC,
        liftAlongC,
        liftAcrossC,
        v * liftAlongC,
        hu * (liftAcrossC / crossStrokes),
      );
      const aVal = strokeC * smoothstep(0.3, 0.62, liftedC);

      const idx = (y * size + x) * 4;
      const rb = toByte(rVal);
      const gb = Math.max(rb, toByte(gVal));
      const bb = Math.max(gb, toByte(bVal));
      data[idx] = rb;
      data[idx + 1] = gb;
      data[idx + 2] = bb;
      data[idx + 3] = toByte(aVal);
    }
  }

  return { data, width: size, height: size };
}

/** 2x2 box downsample for the tiniest tail mips (4x4, 2x2, 1x1) where sub-pixel strokes converge to mean tone. */
function downsampleMip(src: MipLevel): MipLevel {
  const w = Math.max(1, src.width >> 1);
  const h = Math.max(1, src.height >> 1);
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy0 = (y * 2) * src.width;
    const sy1 = Math.min(src.height - 1, y * 2 + 1) * src.width;
    for (let x = 0; x < w; x++) {
      const sx0 = x * 2;
      const sx1 = Math.min(src.width - 1, sx0 + 1);
      const i00 = (sy0 + sx0) * 4;
      const i10 = (sy0 + sx1) * 4;
      const i01 = (sy1 + sx0) * 4;
      const i11 = (sy1 + sx1) * 4;
      const out = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) {
        data[out + c] = Math.round(
          (src.data[i00 + c]! + src.data[i10 + c]! + src.data[i01 + c]! + src.data[i11 + c]!) * 0.25,
        );
      }
      // Preserve strict nesting R <= G <= B after rounding.
      if (data[out + 1]! < data[out]!) data[out + 1] = data[out]!;
      if (data[out + 2]! < data[out + 1]!) data[out + 2] = data[out + 1]!;
    }
  }
  return { data, width: w, height: h };
}

function buildHatchTamTexture(anisotropy: number): THREE.DataTexture {
  // Levels 0..5 (256..8): direct contrast-preserving synthesis with nested stroke counts.
  // Primary: 32, 16, 8, 4, 2, 1 (8 texels per stroke at every level).
  // Cross:   24, 12, 6, 3, 2, 1 (~0.75x primary, matching original hp / 1.3).
  const crossCounts = [24, 12, 6, 3, 2, 1];
  const mipmaps: MipLevel[] = [];
  for (let level = 0; level <= 5; level++) {
    const size = BAKED_TEX_SIZE >> level;
    const primary = HATCH_TAM_BASE_STROKES >> level;
    mipmaps.push(buildHatchTamMip(size, primary, crossCounts[level]!));
  }
  // Levels 6..8 (4, 2, 1): smooth convergence to average tone for extreme minification.
  for (let level = 6; level <= 8; level++) {
    mipmaps.push(downsampleMip(mipmaps[level - 1]!));
  }

  const base = mipmaps[0]!;
  const tex = new THREE.DataTexture(base.data, base.width, base.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.mipmaps = mipmaps;
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

function buildCobbleTexture(anisotropy: number): THREE.DataTexture {
  const S = BAKED_TEX_SIZE;
  const C = COBBLE_CELLS;
  const data = new Uint8Array(S * S * 4);

  // Precompute jittered Voronoi cell centers, tone, and id hash on the periodic C x C grid.
  const cellOx = new Float32Array(C * C);
  const cellOy = new Float32Array(C * C);
  const cellTone = new Uint8Array(C * C);
  const cellHash = new Uint8Array(C * C);
  for (let cy = 0; cy < C; cy++) {
    for (let cx = 0; cx < C; cx++) {
      const k = cy * C + cx;
      cellOx[k] = 0.5 + (hash2i(cx, cy, 5003) - 0.5) * 0.7;
      cellOy[k] = 0.5 + (hash2i(cx, cy, 5011) - 0.5) * 0.7;
      // Per-stone tone variation in [0.88, 1.12] mapped linearly to [0, 255].
      cellTone[k] = toByte(hash2i(cx, cy, 5021));
      cellHash[k] = toByte(hash2i(cx, cy, 5039));
    }
  }

  for (let y = 0; y < S; y++) {
    const py = ((y + 0.5) / S) * C;
    const cy = Math.floor(py);
    const fy = py - cy;
    for (let x = 0; x < S; x++) {
      const px = ((x + 0.5) / S) * C;
      const cx = Math.floor(px);
      const fx = px - cx;

      let f1 = 9;
      let f2 = 9;
      let who = 0;
      for (let j = -1; j <= 1; j++) {
        const wy = wrap(cy + j, C);
        const row = wy * C;
        for (let i = -1; i <= 1; i++) {
          const wx = wrap(cx + i, C);
          const k = row + wx;
          const dx = i + cellOx[k]! - fx;
          const dy = j + cellOy[k]! - fy;
          const d = Math.hypot(dx, dy);
          if (d < f1) {
            f2 = f1;
            f1 = d;
            who = k;
          } else if (d < f2) {
            f2 = d;
          }
        }
      }

      // Seam/groove mask matching pat 14: 1.0 along Voronoi cell borders, 0 inside stones.
      const seam = 1 - smoothstep(0.05, 0.13, f2 - f1);
      const idx = (y * S + x) * 4;
      data[idx] = toByte(seam);
      data[idx + 1] = cellTone[who]!;
      data[idx + 2] = cellHash[who]!;
      data[idx + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = true;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

/** Creates the shared set of pre-baked 2D tileable NPR textures. */
export function createBakedTextures(maxAnisotropy = BAKED_ANISOTROPY): BakedTextures {
  const anisotropy = Math.max(1, Math.min(BAKED_ANISOTROPY, Math.floor(maxAnisotropy)));
  const paper = buildPaperTexture();
  const noise2D = buildNoise2DTexture();
  const hatchTAM = buildHatchTamTexture(anisotropy);
  const cobble = buildCobbleTexture(anisotropy);

  return {
    paper,
    noise2D,
    hatchTAM,
    cobble,
    dispose(): void {
      paper.dispose();
      noise2D.dispose();
      hatchTAM.dispose();
      cobble.dispose();
    },
  };
}
