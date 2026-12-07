// Thermal & power control profiles and adaptive frame pacing (cross-platform: desktop & mobile).
// Pure: no Three.js, no DOM, no wall clock (timestamps are passed in).

export type PowerMode = 'eco' | 'balanced' | 'ultra';
export const POWER_MODES: readonly PowerMode[] = ['eco', 'balanced', 'ultra'];
export const POWER_KEY = 'lc:power';

export interface PowerProfile {
  readonly mode: PowerMode;
  readonly maxPixelRatio: number;
  /** Temporary DPR cap during sustained camera motion (0 = disabled, keep maxPixelRatio). */
  readonly interactiveMaxPixelRatio: number;
  readonly allowSuperSample: boolean;
  /** Target frames per second while active (0 = uncapped). */
  readonly activeFps: number;
  /** Target frames per second while calm/idle (0 = uncapped). */
  readonly idleFps: number;
  /** Milliseconds of inactivity before dropping from activeFps to idleFps. */
  readonly idleAfterMs: number;
  /** Milliseconds of inactivity before entering 0 Hz deep-sleep (holding the last frame; 0 = never sleep). */
  readonly sleepAfterMs: number;
  readonly preferHalfInk: boolean;
  /** 2-tap rotated diagonal ink edge detection (INK_2TAP). */
  readonly fastInk: boolean;
  /** 8-tap alternating-ring night halo (HALO_FAST). */
  readonly fastHalo: boolean;
  /** 16-step horizon + 8-tap contact grounding shade (SHADE_16). */
  readonly fastShade: boolean;
  /** Pre-baked 2D tileable paper/noise/TAM/cobble textures (BAKED_SURFACE + BAKED_PAPER). */
  readonly bakedShaders: boolean;
  /** Quarter-resolution night halo pass (HALO_TEX). */
  readonly haloDownsample: boolean;
  /** Static G-buffer cache when camera & scene are steady. */
  readonly staticCache: boolean;
  /** Maximum grounding height map dimension (512 or 1024). */
  readonly groundSizeCap: number;
  /** Minimum ms between routine grounding re-bakes (0 = legacy GROUND_ITEMS=4 frames). */
  readonly groundIntervalMs: number;
  /** Minimum ms between wind field texture uploads. */
  readonly windIntervalMs: number;
  readonly powerPreference: 'low-power' | 'high-performance';
}

export function isPowerMode(v: string | null | undefined): v is PowerMode {
  return v === 'eco' || v === 'balanced' || v === 'ultra';
}

export function defaultPowerMode(automated = false): PowerMode {
  return automated ? 'ultra' : 'balanced';
}

export function nextPowerMode(mode: PowerMode): PowerMode {
  const idx = POWER_MODES.indexOf(mode);
  return POWER_MODES[(idx + 1) % POWER_MODES.length]!;
}

export function powerProfile(mode: PowerMode, phone: boolean): PowerProfile {
  switch (mode) {
    case 'eco':
      return {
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
      };
    case 'balanced':
      return {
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
      };
    case 'ultra':
      return {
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
        groundSizeCap: phone ? 512 : 1024,
        groundIntervalMs: 0,
        windIntervalMs: 33,
        powerPreference: 'high-performance',
      };
  }
}

export type LoopState = 'active' | 'idle' | 'sleep' | 'hidden';

export interface FramePacer {
  touch(now: number): void;
  /** Drops immediately into idle pacing while letting deep-sleep count down from `now`. */
  idleNow(now: number): void;
  setProfile(profile: PowerProfile): void;
  setFpsOverride(fps: number | null): void;
  loopState(now: number, active: boolean): 'active' | 'idle' | 'sleep';
  targetFps(now: number, active: boolean): number;
  targetIntervalMs(now: number, active: boolean): number;
  shouldDraw(now: number, active: boolean): boolean;
  reset(now: number): void;
}

/** Cadence tolerance so 60Hz/120Hz rAF jitter never skips an intended vsync tick. */
const CADENCE_TOLERANCE = 0.92;
/** Early-arrival tolerance for idle rAF gating (0.08), aligned with CADENCE_TOLERANCE = 0.92. */
const IDLE_EARLY_TOLERANCE = 1 - CADENCE_TOLERANCE;

export function createFramePacer(profile: PowerProfile, fpsOverride?: number | null): FramePacer {
  let current = profile;
  let override: number | null =
    fpsOverride !== undefined && fpsOverride !== null && Number.isFinite(fpsOverride) && fpsOverride > 0
      ? fpsOverride
      : null;
  let lastActive = -Infinity;
  let lastDraw = -Infinity;

  const loopState = (now: number, active: boolean): 'active' | 'idle' | 'sleep' => {
    if (override !== null && override > 0) return 'active';
    if (active || now - lastActive < current.idleAfterMs) return 'active';
    if (current.sleepAfterMs > 0 && now - lastActive >= current.sleepAfterMs) return 'sleep';
    return 'idle';
  };

  const targetFps = (now: number, active: boolean): number => {
    if (override !== null && override > 0) return override;
    return active || now - lastActive < current.idleAfterMs ? current.activeFps : current.idleFps;
  };

  return {
    touch(now: number) {
      lastActive = now;
    },
    idleNow(now: number) {
      lastActive = Math.min(lastActive, now - current.idleAfterMs);
    },
    setProfile(next: PowerProfile) {
      current = next;
    },
    setFpsOverride(fps: number | null) {
      override = fps !== null && Number.isFinite(fps) && fps > 0 ? fps : null;
    },
    loopState,
    targetFps,
    targetIntervalMs(now: number, active: boolean): number {
      const fps = targetFps(now, active);
      return fps > 0 ? 1000 / fps : 0;
    },
    shouldDraw(now: number, active: boolean): boolean {
      const fps = targetFps(now, active);
      if (fps <= 0) {
        lastDraw = now;
        return true;
      }
      const interval = 1000 / fps;
      if (lastDraw === -Infinity || now < lastDraw || now - lastDraw >= interval * CADENCE_TOLERANCE) {
        lastDraw = now;
        return true;
      }
      return false;
    },
    reset(now: number) {
      lastDraw = -Infinity;
      lastActive = now;
    },
  };
}

export interface FrameScheduleDecision {
  readonly state: 'active' | 'idle' | 'sleep';
  /** Target frame interval in ms (0 = uncapped vsync). */
  readonly intervalMs: number;
}

export interface LoopSchedulerHost {
  now(): number;
  scheduleRaf(cb: (now: number) => void): number;
  cancelRaf(id: number): void;
  scheduleTimer(cb: () => void, ms: number): number;
  cancelTimer(id: number): void;
  /** Runs one delivered frame; returns how the scheduler should wait for the next one. */
  onFrame(now: number, forced: boolean): FrameScheduleDecision;
}

export interface LoopScheduler {
  start(): void;
  stop(): void;
  setHidden(hidden: boolean): void;
  /** Wakes immediately from Idle Timer or Deep-Sleep with zero extra idle-period latency. */
  wake(kind?: 'active' | 'single'): void;
  readonly state: LoopState;
  readonly wokeFromSleep: boolean;
}

/**
 * Four-state foreground loop scheduler:
 *   Active VSync  <->  Idle Timer (single-shot timer + rAF on absolute epoch deadline)
 *                 <->  Deep-Sleep (0 Hz, holding last rendered frame)
 *                 <->  Hidden (all timers/rAF cancelled)
 */
export function createLoopScheduler(host: LoopSchedulerHost): LoopScheduler {
  let running = false;
  let hidden = false;
  let state: LoopState = 'hidden';
  let rafId: number | null = null;
  let timerId: number | null = null;
  let generation = 0;
  let forced = false;
  let wokeFromSleep = false;
  let nextDue = -Infinity;
  let idlePeriod = 0;
  let leadMs = 6;
  let timerTarget = -Infinity;

  const cancelPending = (): void => {
    if (rafId !== null) {
      host.cancelRaf(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      host.cancelTimer(timerId);
      timerId = null;
    }
  };

  const armRaf = (): void => {
    if (!running || hidden || rafId !== null) return;
    const gen = generation;
    rafId = host.scheduleRaf((ts) => {
      if (gen !== generation) return;
      rafId = null;
      if (!running || hidden) return;
      // If an idle timer woke a vsync early, wait one more vsync without drawing.
      if (!forced && state === 'idle' && idlePeriod >= 45 && nextDue !== -Infinity && ts < nextDue - idlePeriod * IDLE_EARLY_TOLERANCE) {
        armRaf();
        return;
      }
      const isForced = forced;
      forced = false;
      const decision = host.onFrame(ts, isForced);
      wokeFromSleep = false;
      if (!running || hidden) return;
      scheduleNext(ts, decision);
    });
  };

  const scheduleNext = (now: number, decision: FrameScheduleDecision): void => {
    state = decision.state;
    if (decision.state === 'sleep') {
      nextDue = -Infinity;
      idlePeriod = 0;
      return;
    }
    if (decision.state === 'idle' && decision.intervalMs >= 45) {
      const period = decision.intervalMs;
      if (idlePeriod !== period || nextDue === -Infinity || now - nextDue > period * 2) {
        nextDue = now + period;
      } else {
        while (nextDue <= now + 1) nextDue += period;
      }
      idlePeriod = period;
      const waitMs = nextDue - now - leadMs;
      if (waitMs >= 4) {
        const gen = generation;
        timerTarget = now + waitMs;
        timerId = host.scheduleTimer(() => {
          if (gen !== generation) return;
          timerId = null;
          if (!running || hidden) return;
          const late = Math.max(0, host.now() - timerTarget);
          leadMs = Math.max(2, Math.min(14, leadMs * 0.8 + (late + 4) * 0.2));
          armRaf();
        }, Math.round(waitMs));
        return;
      }
      armRaf();
      return;
    }
    nextDue = -Infinity;
    idlePeriod = 0;
    armRaf();
  };

  return {
    get state() {
      return hidden ? 'hidden' : state;
    },
    get wokeFromSleep() {
      return wokeFromSleep;
    },
    start() {
      if (running) return;
      running = true;
      generation++;
      if (hidden) {
        state = 'hidden';
        return;
      }
      state = 'active';
      forced = true;
      wokeFromSleep = true;
      nextDue = -Infinity;
      idlePeriod = 0;
      armRaf();
    },
    stop() {
      if (!running) return;
      running = false;
      generation++;
      cancelPending();
      nextDue = -Infinity;
      idlePeriod = 0;
      state = 'hidden';
    },
    setHidden(nextHidden: boolean) {
      if (hidden === nextHidden) return;
      hidden = nextHidden;
      generation++;
      cancelPending();
      nextDue = -Infinity;
      idlePeriod = 0;
      if (hidden) {
        state = 'hidden';
        return;
      }
      if (!running) return;
      state = 'active';
      forced = true;
      wokeFromSleep = true;
      armRaf();
    },
    wake(kind: 'active' | 'single' = 'active') {
      if (!running || hidden) return;
      const wasSleeping = state === 'sleep';
      if (wasSleeping) wokeFromSleep = true;
      if (kind === 'active') {
        state = 'active';
      } else if (wasSleeping) {
        // Gentle paced wake from deep-sleep without forcing uncapped draws.
        state = 'idle';
      }
      nextDue = -Infinity;
      idlePeriod = 0;
      if (timerId !== null) {
        host.cancelTimer(timerId);
        timerId = null;
      }
      if (rafId === null) {
        generation++;
        armRaf();
      }
    },
  };
}

export interface StaticCacheGate {
  /**
   * Evaluates whether the static G-buffer cache should be used on this eligible frame.
   * Returns `'hit'` (reuse cached buffer), `'bake'` (bake then restore), or `'bypass'` (draw directly).
   */
  decide(key: string, cacheValid: boolean, lastKey: string): 'hit' | 'bake' | 'bypass';
  /** Records an ineligible frame (camera moving, lifted changed, rebuild, ground bake). */
  noteBypass(): void;
  /** Resets gate state (power switch, resize, dropAll). */
  reset(): void;
}

/**
 * Hysteresis circuit breaker for the static G-buffer cache:
 * - Waits for 2 consecutive eligible frames with the same key before baking (avoids one-frame thrash).
 * - Trips into a 24-frame cooldown if misses occur repeatedly (e.g. rapid dusk/weather transitions),
 *   preventing miss-bake + full-screen restore overhead from turning net-negative.
 */
export function createStaticCacheGate(): StaticCacheGate {
  let pendingKey = '';
  let steadyCount = 0;
  let cooldown = 0;
  let windowFrames = 0;
  let windowMisses = 0;

  return {
    decide(key, cacheValid, lastKey) {
      if (cacheValid && key === lastKey) {
        cooldown = 0;
        pendingKey = key;
        steadyCount = 2;
        if (++windowFrames >= 16) {
          windowFrames = 0;
          windowMisses = 0;
        }
        return 'hit';
      }
      if (cooldown > 0) {
        cooldown--;
        pendingKey = key;
        steadyCount = 0;
        return 'bypass';
      }
      if (key === pendingKey) {
        steadyCount++;
      } else {
        pendingKey = key;
        steadyCount = 1;
        return 'bypass';
      }
      if (steadyCount < 2) return 'bypass';
      windowFrames++;
      windowMisses++;
      if (windowMisses >= 3 && windowFrames <= 12) {
        cooldown = 24;
        windowFrames = 0;
        windowMisses = 0;
        steadyCount = 0;
        return 'bypass';
      }
      if (windowFrames >= 12) {
        windowFrames = 0;
        windowMisses = 0;
      }
      return 'bake';
    },
    noteBypass() {
      pendingKey = '';
      steadyCount = 0;
      if (cooldown > 0) cooldown--;
    },
    reset() {
      pendingKey = '';
      steadyCount = 0;
      cooldown = 0;
      windowFrames = 0;
      windowMisses = 0;
    },
  };
}
