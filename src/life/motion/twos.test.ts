import { afterEach, describe, expect, test } from 'vitest';
import { MOTION } from '@/style/animation';
import { lifeIdleSync, setLifeIdleSync } from '../quality';
import { onTwos, Twos } from './twos';

afterEach(() => {
  setLifeIdleSync(false);
});

describe('synchronized on-twos idle cadence', () => {
  test('defaults to false and preserves staggered 12 Hz quantization at 60 fps', () => {
    expect(lifeIdleSync()).toBe(false);
    const times = new Set<number>();
    for (let f = 0; f < 60; f++) times.add(onTwos(f / 60 + 1e-6));
    expect(times.size).toBe(MOTION.poseFps);

    const a = new Twos(0);
    const b = new Twos(0.5);
    let aTicks = 0;
    let together = 0;
    for (let f = 0; f < 60; f++) {
      const ta = a.tick(1 / 60);
      const tb = b.tick(1 / 60);
      if (ta > 0) aTicks++;
      if (ta > 0 && tb > 0) together++;
    }
    expect(aTicks).toBe(MOTION.poseFps);
    expect(together).toBe(0);
  });

  test('steps on every delivered 15 Hz and 12 Hz idle tick with zero dropped frames and exact time conservation', () => {
    setLifeIdleSync(true);
    expect(lifeIdleSync()).toBe(true);

    // 15 Hz idle (balanced): dt = 1/15 (~66.7ms < 1/12 = 83.3ms) would drop every other tick without idle sync.
    const a = new Twos(0);
    const b = new Twos(0.5);
    let totalA = 0;
    let totalB = 0;
    for (let f = 0; f < 30; f++) {
      const dt = 1 / 15;
      const sa = a.tick(dt);
      const sb = b.tick(dt);
      expect(sa).toBeCloseTo(dt, 9);
      expect(sb).toBeCloseTo(dt, 9);
      totalA += sa;
      totalB += sb;
    }
    expect(totalA).toBeCloseTo(2, 6);
    expect(totalB).toBeCloseTo(2, 6);

    // 12 Hz idle (eco) with realistic rAF vsync jitter (77ms..88ms): never randomly drops a frame or speeds up.
    const c = new Twos(0.37);
    const dts = [0.078, 0.085, 0.079, 0.088, 0.081, 0.084, 0.077, 0.086];
    let totalC = 0;
    for (const dt of dts) {
      const s = c.tick(dt);
      expect(s).toBeCloseTo(dt, 9);
      totalC += s;
    }
    expect(totalC).toBeCloseTo(
      dts.reduce((sum, x) => sum + x, 0),
      9,
    );
  });

  test('onTwos returns exact time in idle sync (no beat-frequency stutter at 15 Hz) and zero-dt stays paused', () => {
    setLifeIdleSync(true);
    let prev = -1;
    for (let f = 0; f < 30; f++) {
      const t = f / 15;
      const shown = onTwos(t, 0.4);
      expect(shown).toBe(t);
      expect(shown).toBeGreaterThan(prev);
      prev = shown;
    }

    const tw = new Twos(0.8);
    expect(tw.tick(0)).toBe(0);
  });

  test('transitions cleanly between 60 Hz active and 15 Hz idle without double-stepping or losing elapsed time', () => {
    const tw = new Twos(0);
    let total = 0;

    // 3 frames at 60 Hz (0.05s accumulated, below 1/12s threshold so not yet stepped)
    for (let f = 0; f < 3; f++) {
      const s = tw.tick(1 / 60);
      expect(s).toBe(0);
      total += s;
    }

    // Enter idle sync at 15 Hz: first tick carries the 0.05s pending + 1/15s cleanly
    setLifeIdleSync(true);
    const firstIdle = tw.tick(1 / 15);
    expect(firstIdle).toBeCloseTo(3 / 60 + 1 / 15, 9);
    total += firstIdle;

    for (let f = 0; f < 14; f++) {
      const s = tw.tick(1 / 15);
      expect(s).toBeCloseTo(1 / 15, 9);
      total += s;
    }
    expect(total).toBeCloseTo(3 / 60 + 1, 6);

    // Return to 60 Hz active: resumes normal 12 Hz cadence
    setLifeIdleSync(false);
    let activeTicks = 0;
    for (let f = 0; f < 60; f++) {
      const s = tw.tick(1 / 60);
      if (s > 0) activeTicks++;
      total += s;
    }
    expect(activeTicks).toBe(MOTION.poseFps);
    expect(total).toBeCloseTo(3 / 60 + 2, 6);
  });

  test('preserves phase staggering across multiple Twos instances after entering and exiting lifeIdleSync', () => {
    const phases = [0, 0.2, 0.4, 0.6, 0.8];
    const actors = phases.map((p) => new Twos(p));
    const totals = phases.map(() => 0);

    // Warm up at 60 Hz active (1 second)
    for (let f = 0; f < 60; f++) {
      let fired = 0;
      actors.forEach((tw, i) => {
        const s = tw.tick(1 / 60);
        if (s > 0) {
          fired++;
          totals[i]! += s;
        }
      });
      expect(fired).toBeLessThanOrEqual(1);
    }

    // Enter 15 Hz idle sync (2 seconds)
    setLifeIdleSync(true);
    for (let f = 0; f < 30; f++) {
      actors.forEach((tw, i) => {
        const s = tw.tick(1 / 15);
        expect(s).toBeGreaterThan(0);
        totals[i]! += s;
      });
    }

    // Exit back to 60 Hz active (2 seconds = 120 frames): stagger must remain intact
    setLifeIdleSync(false);
    const ticksAfter = phases.map(() => 0);
    const elapsedAfter = phases.map(() => 0);
    let maxSimultaneous = 0;
    for (let f = 0; f < 120; f++) {
      let fired = 0;
      actors.forEach((tw, i) => {
        const s = tw.tick(1 / 60);
        if (s > 0) {
          fired++;
          ticksAfter[i]!++;
          elapsedAfter[i]! += s;
          totals[i]! += s;
        }
      });
      if (fired > maxSimultaneous) maxSimultaneous = fired;
    }

    // Every instance still runs at 12 Hz (24 ticks in 2s) and never collides with another slot.
    expect(maxSimultaneous).toBe(1);
    for (let i = 0; i < actors.length; i++) {
      expect(ticksAfter[i]).toBe(MOTION.poseFps * 2);
      // Real time is conserved (no phantom phaseOffset jump on idle exit): at most 1 pose period still in carry.
      expect(elapsedAfter[i]!).toBeLessThanOrEqual(2 + 1e-6);
      expect(elapsedAfter[i]!).toBeGreaterThan(2 - 1 / MOTION.poseFps - 1e-6);
    }
  });
});
