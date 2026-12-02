// Thermal & power control profiles and adaptive frame pacing (cross-platform: desktop & mobile).
// Pure: no Three.js, no DOM, no wall clock (timestamps are passed in).

export type PowerMode = 'eco' | 'balanced' | 'ultra';
export const POWER_MODES: readonly PowerMode[] = ['eco', 'balanced', 'ultra'];
export const POWER_KEY = 'lc:power';

export interface PowerProfile {
  readonly mode: PowerMode;
  readonly maxPixelRatio: number;
  readonly allowSuperSample: boolean;
  /** Target frames per second while active (0 = uncapped). */
  readonly activeFps: number;
  /** Target frames per second while calm/idle (0 = uncapped). */
  readonly idleFps: number;
  /** Milliseconds of inactivity before dropping from activeFps to idleFps. */
  readonly idleAfterMs: number;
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
      };
    case 'balanced':
      return {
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
      };
    case 'ultra':
      return {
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
        groundSizeCap: phone ? 512 : 1024,
        groundIntervalMs: 0,
        windIntervalMs: 33,
        powerPreference: 'high-performance',
      };
  }
}

export interface FramePacer {
  touch(now: number): void;
  setProfile(profile: PowerProfile): void;
  setFpsOverride(fps: number | null): void;
  targetFps(now: number, active: boolean): number;
  targetIntervalMs(now: number, active: boolean): number;
  shouldDraw(now: number, active: boolean): boolean;
  reset(now: number): void;
}

/** Cadence tolerance so 60Hz/120Hz rAF jitter never skips an intended vsync tick. */
const CADENCE_TOLERANCE = 0.92;

export function createFramePacer(profile: PowerProfile, fpsOverride?: number | null): FramePacer {
  let current = profile;
  let override: number | null =
    fpsOverride !== undefined && fpsOverride !== null && Number.isFinite(fpsOverride) && fpsOverride > 0
      ? fpsOverride
      : null;
  let lastActive = -Infinity;
  let lastDraw = -Infinity;

  const targetFps = (now: number, active: boolean): number => {
    if (override !== null && override > 0) return override;
    return active || now - lastActive < current.idleAfterMs ? current.activeFps : current.idleFps;
  };

  return {
    touch(now: number) {
      lastActive = now;
    },
    setProfile(next: PowerProfile) {
      current = next;
    },
    setFpsOverride(fps: number | null) {
      override = fps !== null && Number.isFinite(fps) && fps > 0 ? fps : null;
    },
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
