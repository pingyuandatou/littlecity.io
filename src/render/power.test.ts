// Thermal & power profiles and adaptive frame pacing (src/render/power.ts).

import { describe, expect, test } from 'vitest';
import {
  createFramePacer,
  createLoopScheduler,
  createStaticCacheGate,
  defaultPowerMode,
  isPowerMode,
  nextPowerMode,
  POWER_KEY,
  POWER_MODES,
  powerProfile,
  type FrameScheduleDecision,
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
        interactiveMaxPixelRatio: 1.25,
        allowSuperSample: false,
        activeFps: 30,
        idleFps: 12,
        idleAfterMs: 1500,
        sleepAfterMs: 30_000,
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
        interactiveMaxPixelRatio: 1.5,
        allowSuperSample: false,
        activeFps: 60,
        idleFps: 15,
        idleAfterMs: 1500,
        sleepAfterMs: 60_000,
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
      interactiveMaxPixelRatio: 0,
      allowSuperSample: true,
      activeFps: 0,
      idleFps: 0,
      idleAfterMs: 1500,
      sleepAfterMs: 0,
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
  test('loopState transitions cleanly from active to idle to sleep, and ultra never sleeps', () => {
    const eco = createFramePacer(powerProfile('eco', true));
    eco.touch(0);
    expect(eco.loopState(500, false)).toBe('active');
    expect(eco.loopState(2000, false)).toBe('idle');
    expect(eco.loopState(30_000, false)).toBe('sleep');
    expect(eco.loopState(30_000, true)).toBe('active');

    // idleNow drops immediately into idle without prematurely triggering sleep
    eco.touch(50_000);
    eco.idleNow(50_000);
    expect(eco.loopState(50_000, false)).toBe('idle');
    expect(eco.loopState(78_500, false)).toBe('sleep');

    const ultra = createFramePacer(powerProfile('ultra', false));
    ultra.touch(0);
    expect(ultra.loopState(1_000_000, false)).toBe('idle');
  });
});

describe('four-state foreground loop scheduler', () => {
  test('uses timer+single-shot rAF in idle, holds 0 Hz in sleep, and wakes immediately on input', () => {
    let clock = 0;
    let nextId = 1;
    const rafs = new Map<number, (ts: number) => void>();
    const timers = new Map<number, { at: number; cb: () => void }>();
    const frames: { now: number; forced: boolean }[] = [];
    let decision: FrameScheduleDecision = { state: 'active', intervalMs: 1000 / 60 };

    const sched = createLoopScheduler({
      now: () => clock,
      scheduleRaf: (cb) => {
        const id = nextId++;
        rafs.set(id, cb);
        return id;
      },
      cancelRaf: (id) => {
        rafs.delete(id);
      },
      scheduleTimer: (cb, ms) => {
        const id = nextId++;
        timers.set(id, { at: clock + ms, cb });
        return id;
      },
      cancelTimer: (id) => {
        timers.delete(id);
      },
      onFrame: (ts, forced) => {
        frames.push({ now: ts, forced });
        return decision;
      },
    });

    const fireRaf = (ts: number): void => {
      clock = ts;
      const entries = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of entries) cb(ts);
    };
    const fireTimers = (ts: number): void => {
      clock = ts;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= ts) {
          timers.delete(id);
          t.cb();
        }
      }
    };

    // Start in active -> arms immediate forced rAF
    sched.start();
    expect(sched.state).toBe('active');
    expect(rafs.size).toBe(1);
    expect(timers.size).toBe(0);

    // Transition to idle 15 Hz (66.67ms) -> arms single timer, NO spinning rAF
    decision = { state: 'idle', intervalMs: 1000 / 15 };
    fireRaf(100);
    expect(frames.length).toBe(1);
    expect(sched.state).toBe('idle');
    expect(rafs.size).toBe(0);
    expect(timers.size).toBe(1);

    // Fire timer -> arms single-shot rAF at target deadline
    fireTimers(162);
    expect(rafs.size).toBe(1);
    expect(timers.size).toBe(0);

    // Deliver idle frame, then transition to deep-sleep -> 0 timers, 0 rAFs
    decision = { state: 'sleep', intervalMs: 0 };
    fireRaf(167);
    expect(frames.length).toBe(2);
    expect(sched.state).toBe('sleep');
    expect(rafs.size).toBe(0);
    expect(timers.size).toBe(0);

    // Single-frame hover wake from deep-sleep: gentle paced rAF (never forced), marks wokeFromSleep
    decision = { state: 'sleep', intervalMs: 0 };
    sched.wake('single');
    expect(sched.wokeFromSleep).toBe(true);
    expect(sched.state).toBe('idle');
    expect(rafs.size).toBe(1);
    fireRaf(5000);
    expect(frames.length).toBe(3);
    expect(frames[2]!.forced).toBe(false);
    expect(sched.state).toBe('sleep');
    expect(rafs.size).toBe(0);
    expect(timers.size).toBe(0);

    // Hidden cancels everything; visible wakes immediately
    decision = { state: 'idle', intervalMs: 1000 / 12 };
    sched.wake('active');
    fireRaf(5016);
    expect(timers.size).toBe(1);
    sched.setHidden(true);
    expect(sched.state).toBe('hidden');
    expect(timers.size).toBe(0);
    expect(rafs.size).toBe(0);
    sched.setHidden(false);
    expect(sched.state).toBe('active');
    expect(rafs.size).toBe(1);
  });

  test('wake(single) respects activeFps pacing in Eco 30fps, Idle, and Deep-Sleep (no 120Hz storm)', () => {
    let clock = 0;
    let nextId = 1;
    const rafs = new Map<number, (ts: number) => void>();
    const timers = new Map<number, { at: number; cb: () => void }>();
    const pacer = createFramePacer(powerProfile('eco', true)); // 30fps active, 12fps idle, 30s sleep
    let draws = 0;
    let singlePending = false;

    const sched = createLoopScheduler({
      now: () => clock,
      scheduleRaf: (cb) => {
        const id = nextId++;
        rafs.set(id, cb);
        return id;
      },
      cancelRaf: (id) => {
        rafs.delete(id);
      },
      scheduleTimer: (cb, ms) => {
        const id = nextId++;
        timers.set(id, { at: clock + ms, cb });
        return id;
      },
      cancelTimer: (id) => {
        timers.delete(id);
      },
      onFrame: (ts, forced) => {
        const pacedActive = singlePending;
        const wantState = pacer.loopState(ts, pacedActive);
        if (wantState === 'sleep' && !forced) return { state: 'sleep', intervalMs: 0 };
        const due = pacer.shouldDraw(ts, pacedActive);
        if (!forced && !due) {
          return { state: wantState, intervalMs: pacer.targetIntervalMs(ts, pacedActive) };
        }
        singlePending = false;
        draws++;
        const nextState = pacer.loopState(ts, false);
        return { state: nextState, intervalMs: nextState === 'sleep' ? 0 : pacer.targetIntervalMs(ts, false) };
      },
    });

    const tick120Hz = (ts: number): void => {
      clock = ts;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= ts) {
          timers.delete(id);
          t.cb();
        }
      }
      const entries = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of entries) cb(ts);
    };
    const hoverWake = (): void => {
      singlePending = true;
      sched.wake('single');
    };

    // 1. Eco 30fps active: spamming wake('single') every 120Hz tick stays capped at 30fps
    pacer.reset(0);
    pacer.touch(0);
    sched.start();
    tick120Hz(0); // initial forced frame
    draws = 0;
    for (let i = 1; i <= 120; i++) {
      hoverWake();
      tick120Hz(i * (1000 / 120));
    }
    expect(draws).toBe(30);

    // 2. Idle (after 1500ms): hover storm stays capped at Eco activeFps (30fps), then returns to idle timer
    draws = 0;
    for (let i = 1; i <= 120; i++) {
      hoverWake();
      tick120Hz(3000 + i * (1000 / 120));
    }
    expect(draws).toBe(30);
    // Stop hovering: once the final queued hover frame lands on cadence, scheduler returns to idle timer.
    for (let i = 121; i <= 124; i++) {
      tick120Hz(3000 + i * (1000 / 120));
    }
    expect(sched.state).toBe('idle');
    expect(timers.size).toBe(1);
    expect(rafs.size).toBe(0);

    // 3. Deep-Sleep (after 30_000ms): hover storm stays capped at 30fps, then returns to 0Hz sleep
    draws = 0;
    for (let i = 1; i <= 120; i++) {
      hoverWake();
      tick120Hz(40_000 + i * (1000 / 120));
    }
    expect(draws).toBe(30);
    for (let i = 121; i <= 124; i++) {
      tick120Hz(40_000 + i * (1000 / 120));
    }
    expect(sched.state).toBe('sleep');
    expect(rafs.size).toBe(0);
    expect(timers.size).toBe(0);
  });

  test('armRaf early-arrival tolerance aligns with CADENCE_TOLERANCE (0.08 / 0.92) without double-gate rejects', () => {
    let clock = 0;
    let nextId = 1;
    const rafs = new Map<number, (ts: number) => void>();
    const timers = new Map<number, { at: number; cb: () => void }>();
    const pacer = createFramePacer(powerProfile('balanced', false)); // 15Hz idle (66.67ms)
    let onFrameCalls = 0;
    let rejectedByPacer = 0;
    let drawn = 0;

    const sched = createLoopScheduler({
      now: () => clock,
      scheduleRaf: (cb) => {
        const id = nextId++;
        rafs.set(id, cb);
        return id;
      },
      cancelRaf: (id) => {
        rafs.delete(id);
      },
      scheduleTimer: (cb, ms) => {
        const id = nextId++;
        timers.set(id, { at: clock + ms, cb });
        return id;
      },
      cancelTimer: (id) => {
        timers.delete(id);
      },
      onFrame: (ts, forced) => {
        onFrameCalls++;
        const due = pacer.shouldDraw(ts, false);
        if (!forced && !due) {
          rejectedByPacer++;
          return { state: 'idle', intervalMs: pacer.targetIntervalMs(ts, false) };
        }
        drawn++;
        return { state: 'idle', intervalMs: pacer.targetIntervalMs(ts, false) };
      },
    });

    const fireRaf = (ts: number): void => {
      clock = ts;
      const entries = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of entries) cb(ts);
    };
    const fireTimers = (ts: number): void => {
      clock = ts;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= ts) {
          timers.delete(id);
          t.cb();
        }
      }
    };

    // Start in idle at t = 2000 (lastDraw becomes 2000, nextDue = 2066.67)
    pacer.reset(0);
    pacer.idleNow(2000);
    sched.start();
    fireRaf(2000);
    expect(drawn).toBe(1);
    expect(timers.size).toBe(1);

    // Timer wakes at t = 2061 (61ms = 91.5% of 66.67ms — inside the old 0.12 vs 0.08 double-gate band).
    // With tightened 0.08 tolerance, armRaf defers without invoking onFrame (no pacer reject beat).
    onFrameCalls = 0;
    rejectedByPacer = 0;
    fireTimers(2061);
    expect(rafs.size).toBe(1);
    fireRaf(2061);
    expect(onFrameCalls).toBe(0);
    expect(rejectedByPacer).toBe(0);
    expect(rafs.size).toBe(1);

    // Next vsync at t = 2066.67 passes both armRaf and pacer.shouldDraw cleanly.
    fireRaf(2000 + 1000 / 15);
    expect(onFrameCalls).toBe(1);
    expect(rejectedByPacer).toBe(0);
    expect(drawn).toBe(2);
  });
});

describe('static cache hysteresis gate', () => {
  test('waits for 2 steady frames before baking, trips cooldown on rapid misses, and recovers when steady', () => {
    const gate = createStaticCacheGate();
    // First eligible frame with key A -> bypass (waits for 2nd steady frame)
    expect(gate.decide('A', false, '')).toBe('bypass');
    // Second consecutive eligible frame with key A -> bake
    expect(gate.decide('A', false, '')).toBe('bake');
    // Subsequent frames with valid cache & same key -> hit
    expect(gate.decide('A', true, 'A')).toBe('hit');
    expect(gate.decide('A', true, 'A')).toBe('hit');

    // Rapid dusk key transitions: 3 misses inside 12 frames trips 24-frame cooldown
    expect(gate.decide('B', true, 'A')).toBe('bypass'); // 1st B
    expect(gate.decide('B', true, 'A')).toBe('bake');   // miss #2
    expect(gate.decide('C', true, 'B')).toBe('bypass'); // 1st C
    expect(gate.decide('C', true, 'B')).toBe('bypass'); // miss #3 -> trips cooldown immediately

    // During cooldown, all frames bypass without baking
    for (let i = 0; i < 24; i++) {
      expect(gate.decide('D', false, 'C')).toBe('bypass');
    }
    // After cooldown expires: 2 consecutive steady frames re-enable baking
    expect(gate.decide('D', false, 'C')).toBe('bypass');
    expect(gate.decide('D', false, 'C')).toBe('bake');
    expect(gate.decide('D', true, 'D')).toBe('hit');
  });
});

describe('shader fast-path defines', () => {
  test('composite and ground shaders expose INK_2TAP, HALO_FAST, SHADE_16, zero-coverage INK_TEX skip, and shared center tId', () => {
    expect(compositeFragment).toContain('#ifdef INK_2TAP');
    expect(compositeFragment).toContain('#ifdef HALO_FAST');
    expect(shadeFragment).toContain('#ifdef SHADE_16');
    // P0-3: explicit LOD 0 on 3D pen noise + exact zero-coverage skip under INK_TEX
    expect(compositeFragment).toContain('textureLod(tNoise');
    expect(compositeFragment).toContain('float penDensityAt(');
    expect(compositeFragment).toContain('if (e > 0.0)');
    // P0-3: shared center tId between surfaceEdgeAt and depthEdgeAt preserving aggregation order
    expect(compositeFragment).toContain('float surfaceEdgeAt(vec2 uv, vec2 px, vec4 s0)');
    expect(compositeFragment).toContain('float depthEdgeAt(vec2 uv, vec2 px, vec4 s0)');
    expect(compositeFragment).toContain('float surf = 0.5 * (surfaceEdgeAt(uv + t1, px, s1) + surfaceEdgeAt(uv + t3, px, s3));');
    expect(compositeFragment).toContain('float depth = 0.5 * (depthEdgeAt(uv + t1, px, s1) + depthEdgeAt(uv + t3, px, s3));');
  });
});
