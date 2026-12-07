// The quality levels and the governor that steps through them (src/render/quality.ts).

import { describe, expect, test } from 'vitest';
import { createGovernor, deviceLevel, GOVERNOR, isSoftwareGpu, qualityLevels, startLevel } from './quality';

describe('levels', () => {
  test('sharpest first: super-sampling goes first, then the pixel ratio toward 2, the half-resolution ink last', () => {
    expect(qualityLevels(3)).toEqual([
      { pixelRatio: 3, superSample: 1, halfInk: false },
      { pixelRatio: 2.5, superSample: 1, halfInk: false },
      { pixelRatio: 2, superSample: 1, halfInk: false },
      { pixelRatio: 2, superSample: 1, halfInk: true },
      { pixelRatio: 1.5, superSample: 1, halfInk: true },
      { pixelRatio: 1, superSample: 1, halfInk: false, rough: true },
      { pixelRatio: 0.7, superSample: 1, halfInk: false, rough: true },
    ]);
    expect(qualityLevels(2).map((q) => [q.pixelRatio, q.halfInk])).toEqual([[2, false], [2, true], [1.5, true], [1, false], [0.7, false]]);
    expect(qualityLevels(2.625).map((q) => q.pixelRatio)).toEqual([2.625, 2, 2, 1.5, 1, 0.7]);
    expect(qualityLevels(1)).toEqual([
      { pixelRatio: 1, superSample: 2, halfInk: false },
      { pixelRatio: 1, superSample: 1.5, halfInk: false },
      { pixelRatio: 1, superSample: 1, halfInk: false },
      { pixelRatio: 1, superSample: 1, halfInk: true },
      { pixelRatio: 0.75, superSample: 1, halfInk: false, rough: true },
      { pixelRatio: 0.5, superSample: 1, halfInk: false, rough: true },
    ]);
    // A 4x screen is drawn at 3 at most.
    expect(qualityLevels(4)[0]!.pixelRatio).toBe(3);
  });
});

describe('where a view starts', () => {
  test('a big 1x screen starts a step below full super-sampling: four times its pixels is more than a frame has time for', () => {
    // 2560 x 1440 drawn at twice the size each way is 14.7 million pixels a frame.
    expect(startLevel(qualityLevels(1), 2560, 1440)).toBe(1);
    expect(startLevel(qualityLevels(1), 2560, 1300)).toBe(1);
    // A laptop's 1x window is small enough to start at the sharpest.
    expect(startLevel(qualityLevels(1), 1440, 800)).toBe(0);
    expect(startLevel(qualityLevels(1), 1920, 1080)).toBe(0);
  });

  test('a screen with no super-sampling starts at its sharpest, as before (the governor finds out)', () => {
    expect(startLevel(qualityLevels(2), 2560, 1440)).toBe(0);
    expect(startLevel(qualityLevels(3), 390, 844)).toBe(0);
    expect(startLevel([{ pixelRatio: 1, superSample: 2, halfInk: false }], 2560, 1440)).toBe(0);
  });
});

/** Runs the governor for `seconds` on a device whose frame takes `costOf(level)` ms; returns the changes. */
function run(costOf: (level: number) => number, seconds: number, opts: { levels?: number; moving?: (t: number) => boolean } = {}) {
  const g = createGovernor(opts.levels ?? 5);
  const changes: { at: number; to: number }[] = [];
  let t = 0;
  while (t < seconds * 1000) {
    // A frame takes its cost, rounded up to the 60 Hz refresh, give or take a little.
    const cost = costOf(g.level);
    const gap = Math.ceil(cost / 16.67 - 0.02) * 16.67 + ((t * 7) % 3) * 0.1;
    t += gap;
    const to = g.frame(gap, opts.moving ? opts.moving(t) : true);
    if (to !== null) changes.push({ at: t, to });
  }
  return { changes, level: g.level };
}

describe('the governor', () => {
  test('a fast device stays at the sharpest level', () => {
    expect(run(() => 9, 120).changes).toEqual([]);
  });

  test('a slow device steps down a level at a time until frames keep up, and stays there', () => {
    // Levels 0 and 1 too slow (a frame every 33 ms), level 2 keeps up.
    const r = run((l) => (l < 2 ? 30 : 12), 300);
    expect(r.level).toBe(2);
    expect(r.changes.map((c) => c.to).slice(0, 2)).toEqual([1, 2]);
    // It tries level 1 again now and then, but not often: the waits double.
    const ups = r.changes.filter((c, i) => i >= 2 && c.to === 1);
    expect(ups.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < ups.length; i++) expect(ups[i]!.at - ups[i - 1]!.at).toBeGreaterThan(GOVERNOR.backoff * 2 ** (i - 1));
  });

  test('a device that slows down later (a hot phone) steps down then; once fast again it comes back up', () => {
    let hot = true;
    const g = createGovernor(5);
    const seen: number[] = [];
    let t = 0;
    while (t < 200_000) {
      if (t > 60_000) hot = false;
      const gap = hot && g.level === 0 ? 33.3 : 16.7;
      t += gap;
      const to = g.frame(gap, true);
      if (to !== null) seen.push(to);
    }
    expect(seen[0]).toBe(1);
    expect(g.level).toBe(0);
  });

  test('a change waits for the picture to move (where it does not show), at most a few seconds', () => {
    // Still for the first 20 s, then moving.
    const still = run((l) => (l === 0 ? 30 : 10), 20, { moving: (t) => t > 20_000 });
    expect(still.changes[0]!.to).toBe(1);
    const at = still.changes[0]!.at;
    const moving = run((l) => (l === 0 ? 30 : 10), 20, { moving: () => true });
    expect(moving.changes[0]!.at).toBeLessThan(at);
    expect(at - moving.changes[0]!.at).toBeLessThanOrEqual(GOVERNOR.waitForMotion + 100);
  });

  test('a frame missed now and then is slow: one in three taking two refreshes is judder, though the median frame is on time', () => {
    // Level 0 a little over what a refresh allows: two frames on time, then one late. (The median is
    // 16.7 ms and no frame is longer than 34 ms: this used to be judged fine, for ever.)
    const g = createGovernor(4);
    const seen: number[] = [];
    let n = 0;
    for (let t = 0; t < 30_000; ) {
      const gap = g.level === 0 && n++ % 3 === 2 ? 33.3 : 16.7;
      t += gap;
      const to = g.frame(gap, true);
      if (to !== null) seen.push(to);
    }
    expect(seen[0]).toBe(1);
    expect(g.level).toBe(1);
  });

  test('on a 120 Hz screen, 60 fps frames (16.7 ms) stay sharp while >60 fps misses (33.3 ms) still step down', () => {
    const keepSharp = createGovernor(4);
    for (let t = 0, n = 0; t < 12_000; ) {
      const gap = n++ % 5 >= 3 ? 16.7 : 8.3;
      t += gap;
      keepSharp.frame(gap, true);
    }
    expect(keepSharp.level).toBe(0);

    const dropSlow = createGovernor(4);
    for (let t = 0, n = 0; t < 12_000; ) {
      const gap = dropSlow.level === 0 && n++ % 5 >= 3 ? 33.3 : 8.3;
      t += gap;
      dropSlow.frame(gap, true);
    }
    expect(dropSlow.level).toBe(1);
  });

  test('a steady 60 on a 120 Hz screen is left alone', () => {
    const g = createGovernor(4);
    let changed = false;
    // A few frames at 120 at the start, then a steady 60.
    for (let i = 0; i < 4000; i++) if (g.frame(i < 30 ? 8.3 : 16.7, true) !== null) changed = true;
    expect(changed).toBe(false);
  });

  test('a level that keeps up for a while and then does not is not gone back to at once: no going to and fro', () => {
    // Level 0 holds for its first 20 s each time, then misses one frame in four (a level right at the edge).
    const g = createGovernor(4);
    const ups: number[] = [];
    let since = 0, n = 0;
    for (let t = 0; t < 600_000; ) {
      const gap = g.level === 0 && t - since > 20_000 && n++ % 4 === 3 ? 33.3 : 16.7;
      t += gap;
      const to = g.frame(gap, true);
      if (to === 0) {
        ups.push(t);
        since = t;
      }
    }
    // Ten minutes: a handful of tries, each further from the last.
    expect(ups.length).toBeGreaterThanOrEqual(1);
    expect(ups.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < ups.length; i++) expect(ups[i]! - ups[i - 1]!).toBeGreaterThan(GOVERNOR.backoff * 2 ** (i - 1));
  });

  test('the frames after an edit (the town rebuilt: the page was busy, not slow to draw) are not slow frames', () => {
    const g = createGovernor(4);
    let changed = false;
    // A town growing by itself: every sixth frame an edit lands, and the two frames after it are long.
    for (let i = 0; i < 6000; i++) {
      const busy = i % 6 < 2;
      if (g.frame(busy ? 50 : 16.7, true, busy) !== null) changed = true;
    }
    expect(changed).toBe(false);
  });

  test('pauses (a hidden tab, a rebuild of a few hundred ms) are not slow frames', () => {
    const g = createGovernor(5);
    let changed = false;
    for (let i = 0; i < 6000; i++) if (g.frame(i % 100 === 0 ? 900 : 16.7, true) !== null) changed = true;
    expect(changed).toBe(false);
  });

  test('a device too slow to draw ten frames in a window is the slowest of all: it steps down, quickly, to the lowest level', () => {
    // 1.3 frames a second (no graphics card, a 1366 x 768 window): every gap is longer than a "pause",
    // and a window never held ten frames, so this was judged fine for ever (found 2026-11-24).
    for (const cost of [770, 300, 180]) {
      const g = createGovernor(6);
      let t = 0;
      let at = Infinity;
      while (t < 30_000) {
        const gap = cost * (1 - 0.1 * g.level);
        t += gap;
        g.frame(gap, false);
        if (g.level === 5) at = Math.min(at, t);
      }
      expect(g.level, `${cost} ms frames`).toBe(5);
      expect(at, `${cost} ms frames`).toBeLessThan(16_000);
    }
  });

  test('a device that is slow only while every frame is busy (a town growing by itself) is still found out', () => {
    const g = createGovernor(6);
    let t = 0;
    while (t < 20_000) {
      const gap = 150 - 18 * g.level;
      t += gap;
      // 30 ms of the gap was the page's own work; the rest is drawing.
      g.frame(gap, true, true, 30);
    }
    expect(g.level).toBeGreaterThan(2);
  });

  test('a page busy with its own work on a fast graphics card keeps its sharpness', () => {
    const g = createGovernor(6);
    let t = 0;
    while (t < 60_000) {
      t += 150;
      g.frame(150, true, true, 140);
    }
    expect(g.level).toBe(0);
  });

  test('a rough level (below the screen\'s own pixels) is only for frames that are really slow', () => {
    const levels = qualityLevels(1);
    const rough = levels.findIndex((q) => q.rough);
    expect(rough).toBeGreaterThan(0);
    const settle = (cost: number): number => {
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      for (let t = 0; t < 60_000; ) {
        const gap = cost * (1 - 0.06 * g.level);
        t += gap;
        g.frame(gap, true);
      }
      return g.level;
    };
    expect(settle(25)).toBe(rough - 1); // 40 a second: sharp at 40 is better than soft at 60
    expect(settle(60)).toBe(levels.length - 1);
  });
});

describe('a frame rate that has nothing to do with the drawing', () => {
  /** Runs a governor over a screen's levels; every change, and where it ends. */
  function play(dpr: number, gap: (level: number, t: number, n: number) => number, seconds: number, start = 0) {
    const levels = qualityLevels(dpr);
    const g = createGovernor(levels.length, start, (i) => levels[i]!.rough === true);
    const path: { at: number; to: number }[] = [];
    const spent = levels.map(() => 0);
    let rough = 0;
    for (let t = 0, n = 0; t < seconds * 1000; n++) {
      const d = gap(g.level, t, n);
      t += d;
      const to = g.frame(d, true);
      if (to !== null) path.push({ at: t, to });
      if (levels[g.level]!.rough) rough += d;
      // Where it settles: the level it spends the second half at (it tries the one above now and then).
      if (t > seconds * 500) spent[g.level]! += d;
    }
    return { level: g.level, settled: spent.indexOf(Math.max(...spent)), path, rough: rough / 1000, levels };
  }

  test('capped at 30 a second (Low Power Mode, a battery saver): never rough, and back to its sharpest for good', () => {
    // Found 2026-11-25 in the live numbers: M3 Max, M4 Pro and iPhones at a steady 31 a second, not one long frame, at the roughest levels.
    for (const dpr of [1, 2, 3]) {
      const r = play(dpr, (_l, t) => 33.3 + ((t * 7) % 3) * 0.1, 300);
      expect(r.level, `at ${dpr}x`).toBe(0);
      expect(r.rough, `at ${dpr}x`).toBe(0);
      expect(r.path.filter((c) => c.at > 60_000), `at ${dpr}x`).toEqual([]);
    }
  });

  test('capped at 30 and started low (remembered from last time): it climbs back', () => {
    for (const start of [3, 4, 6]) expect(play(3, () => 33.3, 300, start).level, `from ${start}`).toBe(0);
  });

  test('slow for its own work whatever the sharpness (45 ms a frame): sharp, as rough would buy nothing', () => {
    expect(play(3, () => 45, 200).level).toBe(0);
  });

  test('one frame in eight long for its own work, at every level: it keeps its sharpness', () => {
    expect(play(3, (_l, _t, n) => (n % 8 === 0 ? 40 : 16.7), 300).level).toBe(0);
  });

  test('a few seconds of stall (a lot happening at once): back to where it was within half a minute', () => {
    for (const hitches of [0, 25]) {
      const r = play(3, (_l, t, n) => (t > 20_000 && t < 25_000 ? 160 : hitches && n % hitches === 0 ? 40 : 16.7), 120);
      expect(r.level).toBe(0);
      expect(r.path.length === 0 || r.path.at(-1)!.at < 55_000, JSON.stringify(r.path)).toBe(true);
    }
  });

  test('a stall as the page starts, then slow at every level alike (a weak laptop): not left rough for the rest of the visit', () => {
    // Found 2026-12-06 in the live numbers: an Intel UHD 600 laptop at its roughest level for every hour it
    // played, 19 a second, as fast as it was at the levels above. A few seconds of stall (the town loading and
    // growing) sent it straight down; the stall passed by itself, so going down seemed to have helped, and a
    // device never fast never looked up again.
    for (const [after, stall] of [[50, 200], [33.3, 200], [45, 120]] as const) {
      for (const start of [0, 2]) {
        const r = play(1, (_l, t) => (t < 8000 ? stall : after), 300, start);
        expect(r.settled, `${after} ms after ${stall} ms, from ${start}: ${JSON.stringify(r.path)}`).toBe(0);
      }
    }
    // Every other frame two refreshes, at every level: as before.
    expect(play(1, (_l, t, n) => (t < 8000 ? 200 : n % 2 ? 66.7 : 33.3), 300, 2).settled).toBe(0);
    // A stall long enough to still be on when it first looks up (a town growing by itself for 20 s).
    for (const start of [0, 2]) expect(play(1, (_l, t) => (t < 20_000 ? 120 : 50), 300, start).settled, `from ${start}`).toBe(0);
    // Neither slow nor fast after it (50 a second): not rough either.
    for (const start of [0, 2]) expect(play(1, (_l, t) => (t < 8000 ? 200 : 20), 300, start).settled, `from ${start}`).toBe(0);
  });

  test('a stall as the page starts, then a little faster at each level down: the climb stops where a level costs', () => {
    // At 60 Hz the third level up costs a whole refresh (67 ms against 50): it settles one below it.
    const r = play(1, (l, t) => (t < 8000 ? 200 : Math.ceil((45 + 4 * (5 - l)) / 16.67) * 16.67), 300, 0);
    expect(r.settled).toBe(4);
    expect(r.path.filter((c) => c.at > 60_000), JSON.stringify(r.path)).toEqual([]);
  });

  test('a stall as the page starts on a device that does need its rough level: it looks up once, and keeps it', () => {
    const r = play(1, (l, t) => (t < 8000 ? 200 : 160 - 18 * l), 600, 2);
    expect(r.settled).toBe(5);
    expect(r.path.filter((c) => c.at > 8000).length, JSON.stringify(r.path)).toBeLessThanOrEqual(2);
  });

  test('two refreshes a frame until the third level (the screen rounds a frame up): it still finds it', () => {
    expect(play(1, (l) => (l < 2 ? 33.3 : 16.7), 300).settled).toBe(2);
  });

  test('a device that needs its rough level, and starts there, keeps it (it looks up once or twice, no more)', () => {
    const r = play(3, (l) => 160 - 18 * l, 600, 6);
    expect(r.settled).toBe(6);
    expect(r.path.length).toBeLessThanOrEqual(6);
  });

  test('a cap that is lifted (plugged in): it carries on as any device', () => {
    const r = play(3, (_l, t) => (t < 60_000 ? 33.3 : 16.7), 200);
    expect(r.level).toBe(0);
    const slow = play(3, (l, t) => (t < 60_000 ? 33.3 : l < 3 ? 60 : 16.7), 300);
    expect(slow.settled).toBe(3);
  });
});

describe('what the device says it is', () => {
  test('drawn by the processor: straight to the lowest level', () => {
    const l = qualityLevels(1);
    for (const gpu of ['Google SwiftShader', 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))', 'llvmpipe (LLVM 15.0.7, 256 bits)', 'Microsoft Basic Render Driver'])
      expect(deviceLevel(l, { gpu })).toBe(l.length - 1);
  });
  test('a weak graphics chip or little memory starts without the super-sampling, or at twice a phone\'s pixels', () => {
    const l = qualityLevels(1);
    expect(l[deviceLevel(l, { gpu: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)' })]!.superSample).toBe(1);
    expect(l[deviceLevel(l, { gpu: 'ANGLE (Intel, Intel(R) HD Graphics 4000)' })]!.superSample).toBe(1);
    const p = qualityLevels(3);
    for (const gpu of ['Mali-G52', 'Adreno (TM) 610', 'PowerVR Rogue GE8320']) expect(p[deviceLevel(p, { gpu })]!.pixelRatio).toBe(2);
    expect(p[deviceLevel(p, { gpu: '', memory: 2 })]!.pixelRatio).toBe(2);
    // None of these ever starts rough.
    expect(p[deviceLevel(p, { gpu: 'Mali-G52' })]!.rough).toBeUndefined();
  });
  test('anything else starts as before', () => {
    const l = qualityLevels(1);
    for (const gpu of ['', 'Apple GPU', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060)', 'Adreno (TM) 750', 'Mali-G715']) expect(deviceLevel(l, { gpu })).toBe(0);
  });
});

describe('power-aware levels and governor', () => {
  test('balanced options cap pixelRatio at 2 and skip super-sampling on 1x displays', () => {
    const opts = { maxPixelRatio: 2, allowSuperSample: false, preferHalfInk: false };
    expect(qualityLevels(1, opts)).toEqual([
      { pixelRatio: 1, superSample: 1, halfInk: false },
      { pixelRatio: 1, superSample: 1, halfInk: true },
      { pixelRatio: 0.75, superSample: 1, halfInk: false, rough: true },
      { pixelRatio: 0.5, superSample: 1, halfInk: false, rough: true },
    ]);
    expect(qualityLevels(3, opts)).toEqual(qualityLevels(2, opts));
    expect(qualityLevels(3, opts)[0]).toEqual({ pixelRatio: 2, superSample: 1, halfInk: false });
  });

  test('eco options cap pixelRatio at 1.5 and start directly at half-resolution ink', () => {
    const opts = { maxPixelRatio: 1.5, allowSuperSample: false, preferHalfInk: true };
    expect(qualityLevels(1, opts)).toEqual([
      { pixelRatio: 1, superSample: 1, halfInk: true },
      { pixelRatio: 0.75, superSample: 1, halfInk: false, rough: true },
      { pixelRatio: 0.5, superSample: 1, halfInk: false, rough: true },
    ]);
    expect(qualityLevels(2, opts)).toEqual([
      { pixelRatio: 1.5, superSample: 1, halfInk: true },
      { pixelRatio: 1, superSample: 1, halfInk: false, rough: true },
      { pixelRatio: 0.7, superSample: 1, halfInk: false, rough: true },
    ]);
    expect(qualityLevels(3, opts)).toEqual(qualityLevels(2, opts));
  });

  test('setTargetFrameMs prevents intentional 30fps and 20fps pacing from triggering quality downgrades', () => {
    for (const fps of [30, 20]) {
      const targetMs = 1000 / fps;
      const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      g.setTargetFrameMs?.(targetMs);
      const changes: number[] = [];
      for (let t = 0; t < 60_000; ) {
        const gap = targetMs + ((t * 7) % 3) * 0.2;
        t += gap;
        const to = g.frame(gap, true);
        if (to !== null) changes.push(to);
      }
      expect(changes, `steady ${fps}fps`).toEqual([]);
      expect(g.level, `steady ${fps}fps`).toBe(0);
    }
  });

  test('setTargetFrameMs still catches genuine GPU lag when frames exceed the target interval', () => {
    const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
    const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
    g.setTargetFrameMs?.(1000 / 30);
    for (let t = 0; t < 30_000; ) {
      // Level 0 lags at 60ms (~16fps) despite 30fps target; level 1 holds steady 33.3ms
      const gap = g.level === 0 ? 60 : 33.33;
      t += gap;
      g.frame(gap, true);
    }
    expect(g.level).toBe(1);
  });

  test('switching targetFrameMs between 60fps and 30fps mid-window does not cause false downgrades', () => {
    const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
    const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
    const changes: number[] = [];
    for (let t = 0; t < 60_000; ) {
      // Alternate active (60fps) for 1s and idle (30fps) for 3s
      const active = t % 4000 < 1000;
      const gap = active ? 1000 / 60 : 1000 / 30;
      g.setTargetFrameMs?.(gap);
      t += gap;
      const to = g.frame(gap, active);
      if (to !== null) changes.push(to);
    }
    expect(changes).toEqual([]);
    expect(g.level).toBe(0);
  });

  test('idle 12-15fps pacing does not promote quality level back up prematurely', () => {
    const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
    const g = createGovernor(levels.length, 2, (i) => levels[i]!.rough === true);
    const idleGap = 1000 / 15;
    g.setTargetFrameMs?.(idleGap);
    for (let t = 0; t < 60_000; ) {
      t += idleGap;
      g.frame(idleGap, false);
    }
    expect(g.level).toBe(2);
  });
});

describe('unified governor invariants (I1-I6)', () => {
  test('isSoftwareGpu identifies software rasterizers and ignores hardware GPUs', () => {
    expect(isSoftwareGpu('Google SwiftShader')).toBe(true);
    expect(isSoftwareGpu('llvmpipe (LLVM 15.0.7, 256 bits)')).toBe(true);
    expect(isSoftwareGpu('Microsoft Basic Render Driver')).toBe(true);
    expect(isSoftwareGpu('ANGLE (Apple, ANGLE Metal Renderer: Apple M2)')).toBe(false);
    expect(isSoftwareGpu('')).toBe(false);
  });

  test('1. idle freeze prevents lookUp and own poisoning across 15Hz jitter', () => {
    const levels = qualityLevels(1);
    const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
    // Startup stall drops level to bottom
    for (let t = 0; t < 8000; t += 200) g.frame(200, true);
    const droppedLevel = g.level;
    expect(droppedLevel).toBe(levels.length - 1);

    // Enter 15Hz idle with jittery 75-85ms gaps for 30s: governor must remain completely frozen
    g.setTargetFrameMs?.(1000 / 15);
    for (let i = 0, t = 0; t < 30_000; i++) {
      const gap = 75 + (i % 3) * 5;
      t += gap;
      expect(g.frame(gap, false)).toBeNull();
    }
    expect(g.level).toBe(droppedLevel);

    // Return to 60Hz active while still genuinely lagging at 60ms (bottom) and 120ms (above):
    // must NOT treat 60ms as 'fast' against a poisoned 75ms idle own.median.
    g.setTargetFrameMs?.(1000 / 60);
    const changes: number[] = [];
    for (let t = 0; t < 60_000; ) {
      const gap = g.level === droppedLevel ? 60 : 120;
      t += gap;
      const to = g.frame(gap, true);
      if (to !== null) changes.push(to);
    }
    // At most one legitimate post-stall lookUp probe that immediately fails and locks at bottom
    expect(g.level).toBe(droppedLevel);
    expect(changes.filter((l) => l < droppedLevel).length).toBeLessThanOrEqual(1);
  });

  test('2. active window survives 1.2s active / 3s idle bursts (step-down and weak-stall climb)', () => {
    // Part A: thermal/GPU slowness at level 0 (33ms) vs level 1 (16.7ms) caught within ~15s wall-clock
    {
      const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      let wall = 0;
      let steppedAt = Infinity;
      while (wall < 20_000) {
        g.setTargetFrameMs?.(1000 / 60);
        const burstEnd = wall + 1200;
        let first = true;
        while (wall < burstEnd) {
          const gap = first && wall > 0 ? 66.7 : g.level === 0 ? 33 : 16.7;
          first = false;
          wall += gap;
          const to = g.frame(gap, true);
          if (to === 1 && steppedAt === Infinity) steppedAt = wall;
        }
        g.setTargetFrameMs?.(1000 / 15);
        for (let i = 0; i < 45; i++) {
          wall += 66.7;
          g.frame(66.7, false);
        }
      }
      expect(g.level).toBe(1);
      expect(steppedAt).toBeLessThan(16_000);
    }

    // Part B: weak-stall UHD 600 (200ms stall then 50ms everywhere) still climbs back to level 0 across bursty play
    {
      const levels = qualityLevels(1);
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      let activeElapsed = 0;
      let wall = 0;
      while (activeElapsed < 140_000) {
        g.setTargetFrameMs?.(1000 / 60);
        const burstEnd = wall + 1200;
        let first = true;
        while (wall < burstEnd) {
          const gap = first && wall > 0 ? 66.7 : activeElapsed < 8000 ? 200 : 50;
          first = false;
          wall += gap;
          activeElapsed += gap;
          g.frame(gap, true);
        }
        g.setTargetFrameMs?.(1000 / 15);
        for (let i = 0; i < 45; i++) {
          wall += 66.7;
          g.frame(66.7, false);
        }
      }
      expect(g.level).toBe(0);
    }
  });

  test('3. idle -> active and sleep -> active boundary gaps cause zero false downgrades', () => {
    const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
    const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
    const changes: number[] = [];
    let wall = 0;
    while (wall < 120_000) {
      // 15Hz idle for 2s
      g.setTargetFrameMs?.(1000 / 15);
      for (let i = 0; i < 30; i++) {
        wall += 66.7;
        const to = g.frame(66.7, false);
        if (to !== null) changes.push(to);
      }
      // Wake to 60Hz active: first frame carries the true 66.7ms idle boundary gap
      g.setTargetFrameMs?.(1000 / 60);
      wall += 66.7;
      const wakeTo = g.frame(66.7, true);
      if (wakeTo !== null) changes.push(wakeTo);
      for (let i = 0; i < 120; i++) {
        wall += 16.7;
        const to = g.frame(16.7, true);
        if (to !== null) changes.push(to);
      }
      // Simulate sleep -> active with explicit skipFrames(2) guarding 0ms + 180ms wake frames
      g.skipFrames(2);
      expect(g.frame(0, true)).toBeNull();
      expect(g.frame(180, true)).toBeNull();
    }
    expect(changes).toEqual([]);
    expect(g.level).toBe(0);
  });

  test('4. idle preserves active attempt (30fps LPM) and active probe trial', () => {
    // Part A: 30fps Low Power Mode in Balanced drops 0 -> 1, dips into 15Hz idle for 20s, resumes -> returns to 0
    {
      const levels = qualityLevels(2, { maxPixelRatio: 2, allowSuperSample: false });
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      // Run active 33.3ms until it drops from level 0 to level 1
      for (let t = 0; t < 20_000 && g.level === 0; t += 33.3) g.frame(33.3, true);
      expect(g.level).toBe(1);
      // Dip into 15Hz idle for 20s (must not wipe attempt)
      g.setTargetFrameMs?.(1000 / 15);
      for (let t = 0; t < 20_000; t += 66.7) g.frame(66.7, false);
      expect(g.level).toBe(1);
      // Resume 60Hz active at 33.3ms -> finishes attempt and reverts to level 0
      g.setTargetFrameMs?.(1000 / 60);
      for (let t = 0; t < 60_000; t += 33.3) g.frame(33.3, true);
      expect(g.level).toBe(0);
    }

    // Part B: active probe trial does not expire during 20s idle
    {
      const levels = qualityLevels(1);
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      // Startup stall drops to bottom (level 5)
      for (let t = 0; t < 8000; t += 200) g.frame(200, true);
      expect(g.level).toBe(5);
      // 50ms triggers lookUp probe to level 4
      for (let t = 0; t < 10_000 && g.level === 5; t += 50) g.frame(50, true);
      expect(g.level).toBe(4);
      expect(g.stable).toBe(false);
      // Dip into 15Hz idle for 20s (> settle + trial = 13.5s)
      g.setTargetFrameMs?.(1000 / 15);
      for (let t = 0; t < 20_000; t += 66.7) g.frame(66.7, false);
      // Resume 60Hz active where level 4 costs 67ms: trial must still be active and fail straight back to 5 with lockout
      g.setTargetFrameMs?.(1000 / 60);
      let backTo5 = false;
      for (let t = 0; t < 8000; t += 67) {
        const to = g.frame(67, true);
        if (to === 5) {
          backTo5 = true;
          break;
        }
      }
      expect(backTo5).toBe(true);
      // Verify probe lockout holds at 50ms (no further upward probes)
      const ups: number[] = [];
      for (let t = 0; t < 60_000; t += 50) {
        const to = g.frame(50, true);
        if (to !== null && to < 5) ups.push(to);
      }
      expect(ups).toEqual([]);
    }
  });

  test('5. target-floor release unlocks noUpUntil = Infinity on 60Hz and Eco 30fps cool-down', () => {
    // Part A: 60Hz stall -> 20ms (ok) at levels 3..5 -> lookUp climbs to level 2 which fails at 26ms ->
    // locks at non-rough level 3 (own.median=20, noUpUntil=Infinity) -> cools to locked 16.7ms -> climbs to 0
    {
      const levels = qualityLevels(1);
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      // Stall drops to level 5
      for (let t = 0; t < 8000; t += 200) g.frame(200, true);
      expect(g.level).toBe(5);
      // 20ms at levels 3..5, 26ms at levels 0..2: climbs 5 -> 4 -> 3 -> 2, fails trial at 2 -> locks at 3
      for (let t = 0; t < 80_000; ) {
        const gap = g.level >= 3 ? 20 : 26;
        t += gap;
        g.frame(gap, true);
      }
      expect(g.level).toBe(3);
      // Device cools to locked 16.7ms (which is > 20 * 0.7 = 14ms, so only target-floor release unlocks it!)
      for (let t = 0; t < 120_000; t += 16.7) g.frame(16.7, true);
      expect(g.level).toBe(0);
    }

    // Part B: Eco 30fps (33.33ms) stall -> 44ms -> lookUp fails at 75ms -> cools to locked 33.3ms -> climbs to 0
    {
      const levels = qualityLevels(2, { maxPixelRatio: 1.5, allowSuperSample: false, preferHalfInk: true });
      const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
      g.setTargetFrameMs?.(1000 / 30);
      // Stall drops to bottom
      for (let t = 0; t < 10_000; t += 200) g.frame(200, true);
      const bottom = levels.length - 1;
      expect(g.level).toBe(bottom);
      // 44ms triggers lookUp probe; upper level fails at 75ms (> th.roughAt=66.7) -> locks at bottom (own.median=44, 44*0.7=30.8 < 33.3)
      for (let t = 0; t < 30_000; ) {
        const gap = g.level === bottom ? 44 : 75;
        t += gap;
        g.frame(gap, true);
      }
      expect(g.level).toBe(bottom);
      // Cools to steady 33.3ms -> target-floor release unlocks and climbs to 0
      for (let t = 0; t < 120_000; t += 33.3) g.frame(33.3, true);
      expect(g.level).toBe(0);
    }
  });

  test('6. failed trial > 50ms respects backoff and software GPU never probes upward', () => {
    // Part A: Level 3 fails trial at 67ms vs level 4 at 50ms -> lookUp must NOT immediately re-probe level 3
    {
      const levels = qualityLevels(1);
      const g = createGovernor(levels.length, 4, (i) => levels[i]!.rough === true);
      // First get a normal fast promotion 4 -> 3 (16.7ms at level 4)
      for (let t = 0; t < 20_000 && g.level === 4; t += 16.7) g.frame(16.7, true);
      expect(g.level).toBe(3);
      // Level 3 fails trial at 67ms (> crawl=50) -> returns to level 4 with downFrom={median:67, trial:true}, backoff=30s
      let failedAt = 0;
      for (let t = 0; t < 10_000 && g.level === 3; t += 67) {
        g.frame(67, true);
        failedAt = t;
      }
      expect(g.level).toBe(4);
      // Now run 50ms at level 4 for 20s (< 30s backoff): must NOT immediately re-probe level 3!
      const reprobes: number[] = [];
      for (let t = 0; t < 20_000; t += 50) {
        const to = g.frame(50, true);
        if (to !== null && to < 4) reprobes.push(failedAt + t);
      }
      expect(reprobes).toEqual([]);
    }

    // Part B: SwiftShader (software: true) starts at bottom and performs 0 upward probes over 600s, even across idle
    {
      const levels = qualityLevels(1);
      const bottom = levels.length - 1;
      const g = createGovernor(levels.length, bottom, (i) => levels[i]!.rough === true, { software: true });
      const changes: number[] = [];
      let t = 0;
      while (t < 600_000) {
        // Active 30s at 100ms (bottom) / 180ms (above)
        g.setTargetFrameMs?.(1000 / 60);
        for (let a = 0; a < 30_000; ) {
          const gap = g.level === bottom ? 100 : 180;
          a += gap;
          t += gap;
          const to = g.frame(gap, true);
          if (to !== null) changes.push(to);
        }
        // Idle 10s at 66.7ms (staticCache)
        g.setTargetFrameMs?.(1000 / 15);
        for (let i = 0; i < 150; i++) {
          t += 66.7;
          const to = g.frame(66.7, false);
          if (to !== null) changes.push(to);
        }
      }
      expect(changes).toEqual([]);
      expect(g.level).toBe(bottom);
    }
  });

  test('7. Visit-2 bottom-start with startup stall still recovers to level 0', () => {
    const levels = qualityLevels(1);
    const bottom = levels.length - 1;
    const g = createGovernor(levels.length, bottom, (i) => levels[i]!.rough === true);
    for (let t = 0; t < 180_000; ) {
      const gap = t < 8000 ? 200 : 50;
      t += gap;
      g.frame(gap, true);
    }
    expect(g.level).toBe(0);
  });

  test('8. Eco 30fps scales th.crawl and th.busySlow properly', () => {
    // Part A: At targetFrameMs=33.33ms, level 0 at 60ms -> level 1 at 45ms is NOT treated as a stall (60 <= th.crawl=83.33)
    {
      const levels = qualityLevels(2, { maxPixelRatio: 1.5, allowSuperSample: false, preferHalfInk: true });
      // Non-rough bottom so it can step 0 -> 1 cleanly
      const g = createGovernor(2, 0);
      g.setTargetFrameMs?.(1000 / 30);
      const changes: number[] = [];
      for (let t = 0; t < 60_000; ) {
        const gap = g.level === 0 ? 60 : 45;
        t += gap;
        const to = g.frame(gap, true);
        if (to !== null) changes.push(to);
      }
      // Dropped 0 -> 1 (helped: 45 <= 60*0.85 = 51) and did NOT treat 60ms as a stall to probe back up
      expect(g.level).toBe(1);
      expect(changes).toEqual([1]);
      expect(levels.length).toBeGreaterThan(1);
    }

    // Part B: At targetFrameMs=66.7ms (idle) and 40ms (25fps active), busy=true gap=66.7 work=2 is NOT 'slow'
    {
      const g = createGovernor(4, 0);
      g.setTargetFrameMs?.(1000 / 15);
      for (let t = 0; t < 30_000; t += 66.7) g.frame(66.7, true, true, 2);
      expect(g.level).toBe(0);

      g.setTargetFrameMs?.(40);
      for (let t = 0; t < 30_000; t += 66.7) g.frame(66.7, true, true, 2);
      expect(g.level).toBe(0);
    }
  });

  test('9. active cadence switch (Eco 30fps -> Balanced 60fps) resets stale own pace', () => {
    const g = createGovernor(3, 0);
    g.setTargetFrameMs?.(1000 / 30);
    // Establish own pace ~45ms in Eco 30fps (slow at all levels -> reverts to level 0 with own={median:45})
    for (let t = 0; t < 40_000; t += 45) g.frame(45, true);
    expect(g.level).toBe(0);

    // Switch to Balanced 60fps where level 0 lags at 40ms and level 1 holds 16.7ms:
    // 40ms must be judged 'slow' (not 'fast' against stale Eco own=45ms)
    g.setTargetFrameMs?.(1000 / 60);
    for (let t = 0; t < 20_000; ) {
      const gap = g.level === 0 ? 40 : 16.7;
      t += gap;
      g.frame(gap, true);
    }
    expect(g.level).toBe(1);
  });

  test('10. stale downFrom is cleared after fast recovery via before', () => {
    const levels = qualityLevels(1);
    const g = createGovernor(levels.length, 1, (i) => levels[i]!.rough === true);
    // Startup stall drops 1 -> 5
    for (let t = 0; t < 8000; t += 200) g.frame(200, true);
    expect(g.level).toBe(5);
    // Fast 16.7ms recovers via `before` directly back to level 1
    for (let t = 0; t < 20_000 && g.level > 1; t += 16.7) g.frame(16.7, true);
    expect(g.level).toBe(1);
    // Hold steady ok (20ms) for 5 minutes (thermal throttle): must NOT spuriously lookUp to level 0
    for (let t = 0; t < 300_000; t += 20) g.frame(20, true);
    expect(g.level).toBe(1);
  });

  test('120Hz Ultra protection: 16.7ms (60fps) frames mixed with 8.3ms never downgrade sharpness, while 33.3ms misses still do', () => {
    // 60% 8.3ms + 40% 16.7ms on 120Hz ProMotion in Ultra (targetFrameMs=0) stays at level 0
    const g1 = createGovernor(4);
    for (let i = 0, t = 0; t < 30_000; i++) {
      const gap = i % 5 >= 3 ? 16.7 : 8.3;
      t += gap;
      expect(g1.frame(gap, true)).toBeNull();
    }
    expect(g1.level).toBe(0);

    // Genuine >60fps misses (33.3ms) mixed with 8.3ms still trigger downgrade
    const g2 = createGovernor(4);
    for (let i = 0, t = 0; t < 12_000; i++) {
      const gap = g2.level === 0 && i % 5 >= 3 ? 33.3 : 8.3;
      t += gap;
      g2.frame(gap, true);
    }
    expect(g2.level).toBe(1);
  });

  test('stable reflects in-flight transitions, attempts, stall recovery, probes, and trials', () => {
    const levels = qualityLevels(1);
    const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
    expect(g.stable).toBe(true);

    // Trigger startup stall -> pending / attempt / downFrom make stable=false
    let sawUnstable = false;
    for (let t = 0; t < 8000; t += 200) {
      g.frame(200, true);
      if (!g.stable) sawUnstable = true;
    }
    expect(sawUnstable).toBe(true);
    expect(g.level).toBe(5);
    expect(g.stable).toBe(false);

    // Recover at 16.7ms back to level 0 and let trial expire -> stable becomes true again
    for (let t = 0; t < 40_000; t += 16.7) g.frame(16.7, true);
    expect(g.level).toBe(0);
    expect(g.stable).toBe(true);
  });

  test('setInteractiveDown suppresses fastRun promotions and skips boundary frames on toggle only', () => {
    const g = createGovernor(4, 2);
    g.setInteractiveDown(true);
    // Repeated calls with same boolean must not keep resetting skipCount
    for (let t = 0; t < 30_000; t += 16.7) {
      g.setInteractiveDown(true);
      g.frame(16.7, true);
    }
    // Even after 30s of fast 16.7ms frames, interactiveDown suppresses promotion
    expect(g.level).toBe(2);

    // Toggling off skips 2 boundary frames (e.g. resize hitches) without downgrading
    g.setInteractiveDown(false);
    expect(g.frame(90, true)).toBeNull();
    expect(g.frame(90, true)).toBeNull();
    // Normal fast frames now promote up to level 0
    for (let t = 0; t < 40_000; t += 16.7) g.frame(16.7, true);
    expect(g.level).toBe(0);
  });

  test('stable becomes true once probe climbs to level 0, probe hits cost boundary, normal slowdown settles at ok, or failed trial settles on faster lower level', () => {
    const levels = qualityLevels(1);
    const rough = (i: number) => levels[i]!.rough === true;

    // (a) Weak-stall probe finishes climbing back to level 0 (Visit-2 bottom-start)
    {
      const g = createGovernor(levels.length, levels.length - 1, rough);
      let sawUnstableDuringClimb = false;
      for (let t = 0; t < 180_000; ) {
        const gap = t < 8000 ? 200 : 50;
        t += gap;
        g.frame(gap, true);
        if (t > 12_000 && g.level > 0 && !g.stable) sawUnstableDuringClimb = true;
      }
      expect(sawUnstableDuringClimb).toBe(true);
      expect(g.level).toBe(0);
      expect(g.stable).toBe(true);
    }

    // (b) Weak-stall probe hits cost boundary and settles with noUpUntil = Infinity
    {
      const g = createGovernor(levels.length, 0, rough);
      for (let t = 0; t < 8000; t += 200) g.frame(200, true);
      expect(g.level).toBe(5);
      expect(g.stable).toBe(false);
      // 50ms at level 5, 67ms above -> probes level 4, fails back to 5 with noUpUntil = Infinity
      for (let t = 0; t < 25_000; ) {
        const gap = g.level === 5 ? 50 : 67;
        t += gap;
        g.frame(gap, true);
      }
      expect(g.level).toBe(5);
      expect(g.stable).toBe(true);
    }

    // (c) Normal GPU slowdown (21 < median <= 50) settles at ok (48-57fps)
    for (const [slowGap, okGap] of [[33, 19], [22, 20]] as const) {
      const g = createGovernor(levels.length, 0, rough);
      for (let t = 0; t < 25_000; ) {
        const gap = g.level === 0 ? slowGap : okGap;
        t += gap;
        g.frame(gap, true);
      }
      expect(g.level, `${slowGap}ms -> ${okGap}ms`).toBe(1);
      expect(g.stable, `${slowGap}ms -> ${okGap}ms`).toBe(true);
    }

    // (d) Failed trial settles on the faster lower level (both fast lower level during backoff and slow lower level)
    {
      // Fast lower level (16.7ms) after level 0 fails trial at 33ms
      const g = createGovernor(4, 1);
      for (let t = 0; t < 20_000 && g.level === 1; t += 16.7) g.frame(16.7, true);
      expect(g.level).toBe(0);
      for (let t = 0; t < 10_000 && g.level === 0; t += 33) g.frame(33, true);
      expect(g.level).toBe(1);
      // One active window at faster lower level (still well within 30s backoff) clears downFrom -> stable=true
      for (let t = 0; t < 5000; t += 16.7) g.frame(16.7, true);
      expect(g.level).toBe(1);
      expect(g.stable).toBe(true);
    }
    {
      // Slow lower level (50ms) at bottom after level 4 fails trial at 67ms (50 < 67 * 0.85 = 56.95)
      const bottom = levels.length - 1;
      const g = createGovernor(levels.length, bottom, rough);
      for (let t = 0; t < 20_000 && g.level === bottom; t += 16.7) g.frame(16.7, true);
      expect(g.level).toBe(bottom - 1);
      for (let t = 0; t < 10_000 && g.level === bottom - 1; t += 67) g.frame(67, true);
      expect(g.level).toBe(bottom);
      for (let t = 0; t < 8000; t += 50) g.frame(50, true);
      expect(g.level).toBe(bottom);
      expect(g.stable).toBe(true);
    }
  });

  test('softenLockout clears Infinity lockout and own pace so a cooled device can retry sharpness', () => {
    const levels = qualityLevels(1);
    const g = createGovernor(levels.length, 0, (i) => levels[i]!.rough === true);
    // Stall drops to bottom
    for (let t = 0; t < 8000; t += 200) g.frame(200, true);
    expect(g.level).toBe(5);
    // 50ms at levels 4..5, 67ms at 0..3 -> climbs 5 -> 4 -> 3, fails at 3 -> locks at level 4 with noUpUntil = Infinity
    for (let t = 0; t < 45_000; ) {
      const gap = g.level >= 4 ? 50 : 67;
      t += gap;
      g.frame(gap, true);
    }
    expect(g.level).toBe(4);
    expect(g.stable).toBe(true);

    // Without softenLockout, 40ms (> 50 * 0.7 = 35ms, > fastMedian) stays locked at level 4 because own.median=50 & noUpUntil=Infinity
    for (let t = 0; t < 20_000; t += 40) g.frame(40, true);
    expect(g.level).toBe(4);

    // Call softenLockout (simulating long deep-sleep cool-down): clears Infinity lockout and own
    g.softenLockout();
    // Verify own was cleared: 40ms at level 4 (with 16.7ms at level 5) is now judged slow rather than fast against old own=50
    for (let t = 0; t < 10_000 && g.level === 4; t += 40) g.frame(40, true);
    expect(g.level).toBe(5);
    // And once cooled to 16.7ms everywhere, lockout is gone so it climbs all the way to level 0
    for (let t = 0; t < 100_000; t += 16.7) g.frame(16.7, true);
    expect(g.level).toBe(0);
    expect(g.stable).toBe(true);
  });
});
