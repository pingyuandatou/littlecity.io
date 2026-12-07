import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { BAKED_ANISOTROPY, BAKED_TEX_SIZE, createBakedTextures } from './baked-textures';
import { packOutputs } from './packed';
import { compositeFragment, haloDownsampleFragment, staticCopyFragment, staticCopyPackedFragment } from './shaders/composite';
import { surfaceFragment } from './shaders/surface';

interface RawMip {
  data: Uint8Array;
  width: number;
  height: number;
}

function getMips(tex: THREE.DataTexture): RawMip[] {
  return tex.mipmaps as unknown as RawMip[];
}

function getBytes(tex: THREE.DataTexture): Uint8Array {
  const data = tex.image.data;
  if (!(data instanceof Uint8Array)) throw new Error('expected Uint8Array texture data');
  return data;
}

/** Mean absolute difference between adjacent texels inside the texture vs across the wrap seam. */
function seamRatio(data: Uint8Array, size: number, channel: number): { hRatio: number; vRatio: number } {
  let interiorH = 0;
  let seamH = 0;
  let interiorV = 0;
  let seamV = 0;
  for (let y = 0; y < size; y++) {
    const row = y * size;
    seamH += Math.abs(data[(row + size - 1) * 4 + channel]! - data[row * 4 + channel]!);
    for (let x = 0; x < size - 1; x++) {
      interiorH += Math.abs(data[(row + x + 1) * 4 + channel]! - data[(row + x) * 4 + channel]!);
    }
  }
  for (let x = 0; x < size; x++) {
    seamV += Math.abs(data[((size - 1) * size + x) * 4 + channel]! - data[x * 4 + channel]!);
    for (let y = 0; y < size - 1; y++) {
      interiorV += Math.abs(data[((y + 1) * size + x) * 4 + channel]! - data[(y * size + x) * 4 + channel]!);
    }
  }
  const avgIntH = interiorH / (size * (size - 1));
  const avgSeamH = seamH / size;
  const avgIntV = interiorV / (size * (size - 1));
  const avgSeamV = seamV / size;
  return { hRatio: avgSeamH / Math.max(avgIntH, 1e-4), vRatio: avgSeamV / Math.max(avgIntV, 1e-4) };
}

function pearson(data: Uint8Array, chA: number, chB: number): number {
  const n = data.length / 4;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < data.length; i += 4) {
    meanA += data[i + chA]!;
    meanB += data[i + chB]!;
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < data.length; i += 4) {
    const da = data[i + chA]! - meanA;
    const db = data[i + chB]! - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  return num / Math.sqrt(Math.max(denA * denB, 1e-9));
}

describe('createBakedTextures', () => {
  it('is 100% deterministic and completely independent of Math.random()', () => {
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.12345);
    try {
      const a = createBakedTextures();
      spy.mockReturnValue(0.98765);
      const b = createBakedTextures();

      expect(getBytes(a.paper)).toEqual(getBytes(b.paper));
      expect(getBytes(a.noise2D)).toEqual(getBytes(b.noise2D));
      expect(getBytes(a.cobble)).toEqual(getBytes(b.cobble));
      const mipsA = getMips(a.hatchTAM);
      const mipsB = getMips(b.hatchTAM);
      expect(mipsA.length).toBe(mipsB.length);
      for (let i = 0; i < mipsA.length; i++) {
        expect(mipsA[i]!.data).toEqual(mipsB[i]!.data);
      }

      a.dispose();
      b.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  it('configures dimensions, formats, filters, and wrapping per contract', () => {
    const t = createBakedTextures();

    for (const tex of [t.paper, t.noise2D, t.hatchTAM, t.cobble]) {
      expect(tex).toBeInstanceOf(THREE.DataTexture);
      expect(tex.image.width).toBe(BAKED_TEX_SIZE);
      expect(tex.image.height).toBe(BAKED_TEX_SIZE);
      expect(tex.format).toBe(THREE.RGBAFormat);
      expect(tex.type).toBe(THREE.UnsignedByteType);
      expect(tex.colorSpace).toBe(THREE.NoColorSpace);
      expect(tex.wrapS).toBe(THREE.RepeatWrapping);
      expect(tex.wrapT).toBe(THREE.RepeatWrapping);
      expect(tex.magFilter).toBe(THREE.LinearFilter);
    }

    expect(t.paper.minFilter).toBe(THREE.LinearFilter);
    expect(t.paper.generateMipmaps).toBe(false);

    expect(t.noise2D.minFilter).toBe(THREE.LinearFilter);
    expect(t.noise2D.generateMipmaps).toBe(false);

    expect(t.hatchTAM.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(t.hatchTAM.generateMipmaps).toBe(false);
    expect(t.hatchTAM.anisotropy).toBe(BAKED_ANISOTROPY);

    expect(t.cobble.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(t.cobble.generateMipmaps).toBe(true);
    expect(t.cobble.anisotropy).toBe(BAKED_ANISOTROPY);

    t.dispose();
  });

  it('clamps hatchTAM and cobble anisotropy to [1, min(4, maxAnisotropy)]', () => {
    const low = createBakedTextures(0);
    expect(low.hatchTAM.anisotropy).toBe(1);
    expect(low.cobble.anisotropy).toBe(1);
    low.dispose();

    const mid = createBakedTextures(2);
    expect(mid.hatchTAM.anisotropy).toBe(2);
    expect(mid.cobble.anisotropy).toBe(2);
    mid.dispose();

    const high = createBakedTextures(16);
    expect(high.hatchTAM.anisotropy).toBe(4);
    expect(high.cobble.anisotropy).toBe(4);
    high.dispose();
  });

  it('builds a full contrast-preserving nested mip chain (256..1) for hatchTAM', () => {
    const t = createBakedTextures();
    const mips = getMips(t.hatchTAM);
    expect(mips).toHaveLength(9);

    for (let level = 0; level < 9; level++) {
      const expected = BAKED_TEX_SIZE >> level;
      const mip = mips[level]!;
      expect(mip.width).toBe(expected);
      expect(mip.height).toBe(expected);
      const bytes = mip.data;
      expect(bytes).toHaveLength(expected * expected * 4);

      let minG = 255;
      let maxG = 0;
      let maxA = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const r = bytes[i]!;
        const g = bytes[i + 1]!;
        const b = bytes[i + 2]!;
        const a = bytes[i + 3]!;
        // Praun et al. nested coherence: R <= G <= B at every texel.
        expect(r).toBeLessThanOrEqual(g);
        expect(g).toBeLessThanOrEqual(b);
        if (g < minG) minG = g;
        if (g > maxG) maxG = g;
        if (a > maxA) maxA = a;
      }

      // Active stroke levels (256..8) preserve crisp stroke contrast rather than blurring to grey.
      if (level <= 5) {
        expect(maxG - minG).toBeGreaterThan(100);
        expect(maxA).toBeGreaterThan(100);
      }
    }

    t.dispose();
  });

  it('produces 4 uncorrelated smooth periodic channels in noise2D', () => {
    const t = createBakedTextures();
    const data = getBytes(t.noise2D);

    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let i = c; i < data.length; i += 4) sum += data[i]!;
      const mean = sum / (BAKED_TEX_SIZE * BAKED_TEX_SIZE);
      expect(mean).toBeGreaterThan(110);
      expect(mean).toBeLessThan(146);

      const { hRatio, vRatio } = seamRatio(data, BAKED_TEX_SIZE, c);
      expect(hRatio).toBeLessThan(1.35);
      expect(vRatio).toBeLessThan(1.35);
    }

    for (let a = 0; a < 4; a++) {
      for (let b = a + 1; b < 4; b++) {
        expect(Math.abs(pearson(data, a, b))).toBeLessThan(0.15);
      }
    }

    t.dispose();
  });

  it('produces seamless tileable paper, cobble, and hatchTAM textures', () => {
    const t = createBakedTextures();

    // Paper: R centered around 0.5 with flecks, G smooth mottling & seamless, A=255.
    const paper = getBytes(t.paper);
    let rSum = 0;
    let gSum = 0;
    let darkFlecks = 0;
    for (let i = 0; i < paper.length; i += 4) {
      const r = paper[i]!;
      rSum += r;
      gSum += paper[i + 1]!;
      if (r < 85) darkFlecks++;
      expect(paper[i + 3]).toBe(255);
    }
    expect(rSum / (BAKED_TEX_SIZE * BAKED_TEX_SIZE)).toBeGreaterThan(120);
    expect(rSum / (BAKED_TEX_SIZE * BAKED_TEX_SIZE)).toBeLessThan(136);
    expect(gSum / (BAKED_TEX_SIZE * BAKED_TEX_SIZE)).toBeGreaterThan(115);
    expect(gSum / (BAKED_TEX_SIZE * BAKED_TEX_SIZE)).toBeLessThan(141);
    expect(darkFlecks).toBeGreaterThan(40);
    expect(darkFlecks).toBeLessThan(800);

    const paperGSeam = seamRatio(paper, BAKED_TEX_SIZE, 1);
    expect(paperGSeam.hRatio).toBeLessThan(1.35);
    expect(paperGSeam.vRatio).toBeLessThan(1.35);

    // Cobble: seamless Voronoi seams in R, varied stone tone in G, id hash in B, A=255.
    const cobble = getBytes(t.cobble);
    let seamPx = 0;
    let interiorPx = 0;
    const tones = new Set<number>();
    for (let i = 0; i < cobble.length; i += 4) {
      const r = cobble[i]!;
      if (r > 200) seamPx++;
      if (r === 0) interiorPx++;
      tones.add(cobble[i + 1]!);
      expect(cobble[i + 3]).toBe(255);
    }
    expect(seamPx).toBeGreaterThan(1000);
    expect(interiorPx).toBeGreaterThan(20000);
    expect(tones.size).toBeGreaterThan(30);

    // Cobble wrap continuity: compare the wrap seam (255 -> 0) against interior cell boundaries (k*16-1 -> k*16).
    const rowDiff = (y0: number, y1: number): number => {
      let sum = 0;
      for (let x = 0; x < BAKED_TEX_SIZE; x++) {
        sum += Math.abs(cobble[(y0 * BAKED_TEX_SIZE + x) * 4]! - cobble[(y1 * BAKED_TEX_SIZE + x) * 4]!);
      }
      return sum / BAKED_TEX_SIZE;
    };
    const colDiff = (x0: number, x1: number): number => {
      let sum = 0;
      for (let y = 0; y < BAKED_TEX_SIZE; y++) {
        sum += Math.abs(cobble[(y * BAKED_TEX_SIZE + x0) * 4]! - cobble[(y * BAKED_TEX_SIZE + x1) * 4]!);
      }
      return sum / BAKED_TEX_SIZE;
    };
    let intRowAvg = 0;
    let intColAvg = 0;
    for (let k = 1; k < 16; k++) {
      intRowAvg += rowDiff(k * 16 - 1, k * 16);
      intColAvg += colDiff(k * 16 - 1, k * 16);
    }
    intRowAvg /= 15;
    intColAvg /= 15;
    expect(rowDiff(255, 0) / intRowAvg).toBeLessThan(1.4);
    expect(colDiff(255, 0) / intColAvg).toBeLessThan(1.4);

    // HatchTAM mip 0 wrap continuity on all 4 channels.
    const tam0 = getMips(t.hatchTAM)[0]!.data;
    for (let c = 0; c < 4; c++) {
      const ratio = seamRatio(tam0, BAKED_TEX_SIZE, c);
      expect(ratio.hRatio).toBeLessThan(1.4);
      expect(ratio.vRatio).toBeLessThan(1.4);
    }

    t.dispose();
  });

  it('disposes all four underlying DataTextures', () => {
    const t = createBakedTextures();
    const spies = [
      vi.spyOn(t.paper, 'dispose'),
      vi.spyOn(t.noise2D, 'dispose'),
      vi.spyOn(t.hatchTAM, 'dispose'),
      vi.spyOn(t.cobble, 'dispose'),
    ];
    t.dispose();
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 1 shader contracts', () => {
  it('keeps surfaceFragment compatible with Direct3D packOutputs and exposes BAKED_SURFACE uniforms', () => {
    const packed = packOutputs(surfaceFragment);
    expect(packed).toContain('layout(location = 0) out highp uvec4 oPacked;');
    expect(surfaceFragment).toContain('#ifdef BAKED_SURFACE');
    expect(surfaceFragment).toContain('uniform sampler2D tNoise2D;');
    expect(surfaceFragment).toContain('uniform sampler2D tHatchTAM;');
    expect(surfaceFragment).toContain('uniform sampler2D tCobble;');
    expect(surfaceFragment).toContain('if (uHatch > 0.0 && hatchable > 0.0)');
  });

  it('exposes BAKED_PAPER, HALO_TEX, dead-work guards, haloDownsampleFragment, and staticCopyFragment', () => {
    expect(compositeFragment).toContain('#ifdef BAKED_PAPER');
    expect(compositeFragment).toContain('uniform sampler2D tPaper;');
    expect(compositeFragment).toContain('#ifdef HALO_TEX');
    expect(compositeFragment).toContain('uniform sampler2D tHalo;');
    expect(compositeFragment).toContain('if (uStars > 0.0 && bg > 0.5 && PAGE_STARS)');
    expect(compositeFragment).toContain('out float nearD');

    expect(compositeFragment).toContain('uniform vec2 uUvScale;');
    expect(compositeFragment).toContain('uniform vec2 uUvMax;');
    expect(compositeFragment).toContain('uniform vec2 uInkUvScale;');
    expect(compositeFragment).toContain('uniform vec2 uInkUvMax;');
    expect(compositeFragment).toContain('uniform vec2 uHaloUvScale;');
    expect(compositeFragment).toContain('uniform vec2 uHaloUvMax;');

    expect(haloDownsampleFragment).toContain('uniform sampler2D tColor;');
    expect(haloDownsampleFragment).toContain('uniform vec2 uInvSize;');
    expect(haloDownsampleFragment).toContain('uniform vec2 uUvScale;');
    expect(haloDownsampleFragment).toContain('uniform vec2 uUvMax;');
    expect(haloDownsampleFragment).toContain('uniform float uFestive;');
    expect(haloDownsampleFragment).toContain('uniform vec3 uLampWarm;');

    expect(staticCopyFragment).toContain('uniform sampler2D tColor;');
    expect(staticCopyFragment).toContain('uniform sampler2D tId;');
    expect(staticCopyFragment).toContain('uniform sampler2D tDepth;');
    expect(staticCopyFragment).toContain('layout(location = 0) out vec4 oColor;');
    expect(staticCopyFragment).toContain('layout(location = 1) out vec4 oId;');
    expect(staticCopyFragment).toContain('gl_FragDepth');

    expect(staticCopyPackedFragment).toContain('uniform highp usampler2D tPacked;');
    expect(staticCopyPackedFragment).toContain('uniform sampler2D tDepth;');
    expect(staticCopyPackedFragment).toContain('layout(location = 0) out highp uvec4 oPacked;');
    expect(staticCopyPackedFragment).toContain('texelFetch(tPacked, p, 0)');
    expect(staticCopyPackedFragment).toContain('gl_FragDepth');
  });
});
