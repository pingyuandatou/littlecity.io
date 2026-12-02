// Thermal & power profiles and adaptive frame pacing (src/render/power.ts).

import { describe, expect, test } from 'vitest';
import {
  createFramePacer,
  defaultPowerMode,
  isPowerMode,
  nextPowerMode,
  POWER_KEY,
  POWER_MODES,
  powerProfile,
} from './power';
import { compositeFragment } from './shaders/composite';
import { shadeFragment } from './shaders/ground';

describe('power modes & profiles', () => {
  test('mode constants, validation, defaults, and cycling', () => {
    expect(POWER_KEY).toBe('lc:power');
    expect(POWER_MODES).toEqual(['eco', 'balanced', 'ultra']);

    expect(isPowerMode('eco')).toBe(true);
    expect(isPowerMode('balanced')).toBe(true);
    expect(isPowerMode('ultra')).toBe(true);
    expect(isPowerMode('')).toBe(false);
    expect(isPowerMode('high')).toBe(false);
    expect(isPowerMode(null)).toBe(false);
    expect(isPowerMode(undefined)).toBe(false);

    expect(defaultPowerMode()).toBe('balanced');
    expect(defaultPowerMode(false)).toBe('balanced');
    expect(defaultPowerMode(true)).toBe('ultra');

    expect(nextPowerMode('eco')).toBe('balanced');
    expect(nextPowerMode('balanced')).toBe('ultra');
    expect(nextPowerMode('ultra')).toBe('eco');
  });

  test('eco profile matches spec on desktop and mobile', () => {
    for (const phone of [false, true]) {
      expect(powerProfile('eco', phone)).toEqual({
        mode: 'eco',
        maxPixelRatio: 1.5,
        allowSuperSample: false,
        activeFps: 30,
        idleFps: 12,
        idleAfterMs: 1500,
        preferHalfInk: true,
        fastInk: true,
        fastHalo: true,
        fastShade: true,
        bakedShaders: true,
        haloDownsample: true,
        staticCache: true,
        groundSizeCap: 512,
        groundIntervalMs: 500,
        windIntervalMs: 100,
        powerPreference: 'low-power',
      });
    }
  });

  test('balanced profile matches spec on desktop and mobile', () => {
    for (const phone of [false, true]) {
      expect(powerProfile('balanced', phone)).toEqual({
        mode: 'balanced',
        maxPixelRatio: 2,
        allowSuperSample: false,
        activeFps: 60,
        idleFps: 15,
        idleAfterMs: 1500,
        preferHalfInk: false,
        fastInk: true,
        fastHalo: true,
        fastShade: true,
        bakedShaders: true,
        haloDownsample: true,
        staticCache: true,
        groundSizeCap: 512,
        groundIntervalMs: 300,
        windIntervalMs: 66,
        powerPreference: 'low-power',
      });
    }
  });

  test('ultra profile matches spec and respects phone groundSizeCap', () => {
    expect(powerProfile('ultra', false)).toEqual({
      mode: 'ultra',
      maxPixelRatio: 3,
      allowSuperSample: true,
      activeFps: 0,
      idleFps: 0,
      idleAfterMs: 1500,
      preferHalfInk: false,
      fastInk: false,
      fastHalo: false,
      fastShade: false,
      bakedShaders: false,
      haloDownsample: false,
      staticCache: false,
      groundSizeCap: 1024,
      groundIntervalMs: 0,
      windIntervalMs: 33,
      powerPreference: 'high-performance',
    });
    expect(powerProfile('ultra', true).groundSizeCap).toBe(512);
  });
});

describe('frame pacer', () => {
  test('ultra profile is uncapped', () => {
    const p = createFramePacer(powerProfile('ultra', false));
    expect(p.targetFps(0, false)).toBe(0);
    expect(p.targetIntervalMs(0, false)).toBe(0);
    expect(p.shouldDraw(0, false)).toBe(true);
    expect(p.shouldDraw(1, false)).toBe(true);
    expect(p.shouldDraw(2, true)).toBe(true);
  });

  test('balanced paces 60fps active and 15fps idle on a 60Hz display', () => {
    const p = createFramePacer(powerProfile('balanced', false));
    p.touch(0);

    // Active window: 0..1499ms -> 60fps (draws every 16.67ms tick, even with small jitter)
    let activeDraws = 0;
    for (let i = 0; i < 60; i++) {
      const t = i * (1000 / 60) - (i % 3 === 1 ? 0.5 : 0);
      expect(p.targetFps(t, false)).toBe(60);
      if (p.shouldDraw(t, false)) activeDraws++;
    }
    expect(activeDraws).toBe(60);

    // After idleAfterMs (1500ms) with active=false -> drops to 15fps (draws every 4th 60Hz tick)
    let idleDraws = 0;
    for (let i = 0; i < 120; i++) {
      const t = 2000 + i * (1000 / 60);
      expect(p.targetFps(t, false)).toBe(15);
      expect(p.targetIntervalMs(t, false)).toBeCloseTo(1000 / 15, 5);
      if (p.shouldDraw(t, false)) idleDraws++;
    }
    expect(idleDraws).toBe(30);

    // Active flag immediately restores 60fps even without touch()
    expect(p.targetFps(5000, true)).toBe(60);
  });

  test('balanced caps a 120Hz display to 60fps active and 15fps idle', () => {
    const p = createFramePacer(powerProfile('balanced', false));
    p.touch(0);

    let activeDraws = 0;
    for (let i = 0; i < 120; i++) {
      const t = i * (1000 / 120);
      if (p.shouldDraw(t, false)) activeDraws++;
    }
    expect(activeDraws).toBe(60);

    let idleDraws = 0;
    for (let i = 0; i < 120; i++) {
      const t = 2000 + i * (1000 / 120);
      if (p.shouldDraw(t, false)) idleDraws++;
    }
    expect(idleDraws).toBe(15);
  });

  test('eco paces 30fps active and 12fps idle on a 60Hz display', () => {
    const p = createFramePacer(powerProfile('eco', true));
    p.touch(0);

    let activeDraws = 0;
    for (let i = 0; i < 60; i++) {
      const t = i * (1000 / 60);
      if (p.shouldDraw(t, false)) activeDraws++;
    }
    expect(activeDraws).toBe(30);

    let idleDraws = 0;
    for (let i = 0; i < 60; i++) {
      const t = 2000 + i * (1000 / 60);
      if (p.shouldDraw(t, false)) idleDraws++;
    }
    expect(idleDraws).toBe(12);
  });

  test('setProfile, setFpsOverride, and reset work cleanly', () => {
    const p = createFramePacer(powerProfile('balanced', false), 24);
    expect(p.targetFps(0, true)).toBe(24);
    expect(p.targetFps(5000, false)).toBe(24);
    expect(p.targetIntervalMs(0, true)).toBeCloseTo(1000 / 24, 5);

    p.setFpsOverride(null);
    expect(p.targetFps(5000, false)).toBe(15);

    p.setFpsOverride(0);
    expect(p.targetFps(5000, false)).toBe(15);

    p.setProfile(powerProfile('eco', false));
    expect(p.targetFps(5000, false)).toBe(12);
    expect(p.targetFps(5000, true)).toBe(30);

    // Draw at 5000, next tick at 5010 would normally be skipped, but reset() allows immediate draw
    expect(p.shouldDraw(5000, false)).toBe(true);
    expect(p.shouldDraw(5010, false)).toBe(false);
    p.reset(5010);
    expect(p.targetFps(5010, false)).toBe(30); // reset(now) refreshes activity window
    expect(p.shouldDraw(5010, false)).toBe(true);
  });
});

describe('shader fast-path defines', () => {
  test('composite and ground shaders expose INK_2TAP, HALO_FAST, and SHADE_16 guards', () => {
    expect(compositeFragment).toContain('#ifdef INK_2TAP');
    expect(compositeFragment).toContain('#ifdef HALO_FAST');
    expect(shadeFragment).toContain('#ifdef SHADE_16');
  });
});
