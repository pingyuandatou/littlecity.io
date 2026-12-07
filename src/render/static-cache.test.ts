import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as THREE from 'three';
import { MeshBuilder } from '@/gen/mesh';
import type { Signals } from '@/life/api';
import type { WeatherSignal } from '@/life/season';
import type * as BakedTexturesModule from './baked-textures';
import { powerProfile } from './power';

const rendererLog = {
  setSizeCalls: 0,
  setPixelRatioCalls: 0,
  getParameterCalls: 0,
  texSubImage2DCalls: 0,
  bindTextureCalls: 0,
  pixelStoreiCalls: 0,
  maxAnisotropy: 8,
  renderedTargets: [] as (THREE.WebGLRenderTarget | null)[],
  renderedMaterials: [] as THREE.Material[],
};

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof THREE>('three');

  class FakeWebGLRenderer {
    autoClear = false;
    info = { autoReset: false, render: { calls: 0, triangles: 0 }, reset: () => {} };
    capabilities = { getMaxAnisotropy: () => rendererLog.maxAnisotropy };
    extensions = { has: () => true };
    private currentRT: THREE.WebGLRenderTarget | null = null;
    private propsMap = new WeakMap<object, Record<string, unknown>>();
    properties = {
      get: (o: object): Record<string, unknown> => {
        let entry = this.propsMap.get(o);
        if (!entry) {
          entry = {
            currentProgram: { isReady: () => true },
            __webglTexture: { id: 'fake-tex' },
          };
          this.propsMap.set(o, entry);
        }
        return entry;
      },
    };
    state = {
      buffers: {
        depth: { setReversed: () => {} },
      },
      bindTexture: () => {
        rendererLog.bindTextureCalls++;
      },
      pixelStorei: () => {
        rendererLog.pixelStoreiCalls++;
      },
    };
    private gl = {
      TEXTURE_2D: 0x0de1,
      RGBA: 0x1908,
      FLOAT: 0x1406,
      UNPACK_FLIP_Y_WEBGL: 0x9240,
      UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
      UNPACK_ALIGNMENT: 0x0cf5,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      TIMEOUT_EXPIRED: 0x911b,
      getExtension: () => null,
      getParameter: () => {
        rendererLog.getParameterCalls++;
        return '';
      },
      texSubImage2D: () => {
        rendererLog.texSubImage2DCalls++;
      },
      pixelStorei: () => {
        rendererLog.pixelStoreiCalls++;
      },
      bindTexture: () => {},
      readPixels: () => {},
      fenceSync: () => ({}),
      flush: () => {},
      clientWaitSync: () => 0,
      deleteSync: () => {},
    };

    getContext(): unknown {
      return this.gl;
    }
    setPixelRatio(): void {
      rendererLog.setPixelRatioCalls++;
    }
    setSize(): void {
      rendererLog.setSizeCalls++;
    }
    setClearColor(): void {}
    getRenderTarget(): THREE.WebGLRenderTarget | null {
      return this.currentRT;
    }
    setRenderTarget(rt: THREE.WebGLRenderTarget | null): void {
      this.currentRT = rt;
    }
    clear(): void {}
    compile(): void {}
    compileAsync(): Promise<void> {
      return Promise.resolve();
    }
    render(scene: THREE.Scene): void {
      rendererLog.renderedTargets.push(this.currentRT);
      for (const child of scene.children) {
        const mesh = child as THREE.Mesh;
        if (mesh.material && !Array.isArray(mesh.material)) {
          rendererLog.renderedMaterials.push(mesh.material);
        }
      }
    }
    dispose(): void {}
  }

  return { ...actual, WebGLRenderer: FakeWebGLRenderer };
});

const bakedSpy = vi.fn();
vi.mock('./baked-textures', async () => {
  const actual = await vi.importActual<typeof BakedTexturesModule>('./baked-textures');
  return {
    ...actual,
    createBakedTextures: (maxAniso?: number) => {
      bakedSpy(maxAniso);
      return actual.createBakedTextures(maxAniso);
    },
  };
});

import { createTownView } from './index';

function makeCanvas(w = 800, h = 600): HTMLCanvasElement {
  return { clientWidth: w, clientHeight: h, width: w, height: h } as unknown as HTMLCanvasElement;
}

function makeSignals(
  seconds: number,
  opts: { night?: boolean; rain?: number; wet?: number } = {},
): Signals & { weather: WeatherSignal } {
  const isNight = opts.night ?? false;
  const rain = opts.rain ?? 0;
  const wet = opts.wet ?? (rain > 0 ? 0.8 : 0);
  return {
    time: {
      phase: isNight ? 0.85 : 0.25,
      part: isNight ? 'night' : 'day',
      isDay: !isNight,
      isDusk: false,
      isNight,
      isDawn: false,
      light: isNight ? 0 : 1,
      seconds,
    },
    wind: () => ({ dirX: 1, dirZ: 0, strength: 0.2 }),
    on: () => () => {},
    weather: {
      kind: rain > 0 ? 'rain' : 'clear',
      rain,
      snow: 0,
      wet,
      cover: 0,
      thaw: 0,
      cloud: rain > 0 ? 0.7 : 0,
      fog: 0,
      flash: 0,
      gust: 0,
    },
  };
}

describe('Render pipeline optimizations (P0 #2, P1 #4, P2)', () => {
  let prevDpr: number | undefined;

  beforeEach(() => {
    prevDpr = (globalThis as { devicePixelRatio?: number }).devicePixelRatio;
    (globalThis as { devicePixelRatio?: number }).devicePixelRatio = 2;
    rendererLog.setSizeCalls = 0;
    rendererLog.setPixelRatioCalls = 0;
    rendererLog.getParameterCalls = 0;
    rendererLog.texSubImage2DCalls = 0;
    rendererLog.bindTextureCalls = 0;
    rendererLog.pixelStoreiCalls = 0;
    rendererLog.maxAnisotropy = 8;
    rendererLog.renderedTargets = [];
    rendererLog.renderedMaterials = [];
    bakedSpy.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevDpr === undefined) delete (globalThis as { devicePixelRatio?: number }).devicePixelRatio;
    else (globalThis as { devicePixelRatio?: number }).devicePixelRatio = prevDpr;
  });

  it('lazy-inits createBakedTextures() only when a bakedShaders profile is active', () => {
    const view = createTownView(makeCanvas(), { packed: false, power: powerProfile('ultra', false) });
    expect(bakedSpy).not.toHaveBeenCalled();

    view.setPower?.(powerProfile('balanced', false));
    expect(bakedSpy).toHaveBeenCalledTimes(1);
    expect(bakedSpy).toHaveBeenCalledWith(8);

    // Subsequent switches reuse the already-allocated textures.
    view.setPower?.(powerProfile('ultra', false));
    view.setPower?.(powerProfile('eco', false));
    expect(bakedSpy).toHaveBeenCalledTimes(1);

    view.dispose();
  });

  it('enables static G-buffer cache on Windows packed path, bypasses on rain ripples, and disposes VRAM on Ultra', () => {
    const view = createTownView(makeCanvas(), { packed: true, power: powerProfile('balanced', false) });
    // Frame 1 bakes grounding map (bypass), frame 2 warmup 1 (bypass), frame 3 warmup 2 (bake), frame 4 hit.
    view.render(makeSignals(1.0));
    view.render(makeSignals(1.016));
    view.render(makeSignals(1.032));
    view.render(makeSignals(1.048));

    const afterHit = view.stats();
    expect(afterHit.staticCacheMisses).toBe(1);
    expect(afterHit.staticCacheHits).toBe(1);

    // Verify packed RGBA16UI static target (distinct from town.draw) was allocated and staticCopyPackedFragment + unpackFragment both ran.
    const packedTargets = [
      ...new Set(
        rendererLog.renderedTargets.filter(
          (rt): rt is THREE.WebGLRenderTarget =>
            rt !== null && rt.texture.internalFormat === 'RGBA16UI' && rt.width === 1600 && rt.height === 1200,
        ),
      ),
    ];
    expect(packedTargets).toHaveLength(2);
    const packedStaticTarget = packedTargets[1]!;
    expect(
      rendererLog.renderedMaterials.some(
        (m) =>
          (m as THREE.RawShaderMaterial).fragmentShader?.includes('uniform highp usampler2D tPacked;') &&
          (m as THREE.RawShaderMaterial).fragmentShader?.includes('gl_FragDepth'),
      ),
    ).toBe(true);
    expect(
      rendererLog.renderedMaterials.some(
        (m) =>
          (m as THREE.RawShaderMaterial).fragmentShader?.includes('uniform highp usampler2D tPacked;') &&
          (m as THREE.RawShaderMaterial).fragmentShader?.includes('layout(location = 1) out vec4 oId;'),
      ),
    ).toBe(true);

    // Rain puddles active (sf.wet[1] > 0) must bypass static cache so puddle ripples animate.
    const hitsBeforeRain = view.stats().staticCacheHits ?? 0;
    const bypassesBeforeRain = view.stats().staticCacheBypasses ?? 0;
    view.render(makeSignals(1.064, { rain: 0.6, wet: 0.8 }));
    expect(view.stats().staticCacheHits).toBe(hitsBeforeRain);
    expect(view.stats().staticCacheBypasses).toBe(bypassesBeforeRain + 1);

    // Trigger night halo allocation so we can verify both staticTown and haloRT dispose on Ultra switch.
    view.render(makeSignals(1.08, { night: true }));
    const haloRT = rendererLog.renderedTargets.find((rt) => rt !== null && rt.width === 400 && rt.height === 300);
    expect(haloRT).toBeDefined();
    const haloDisposeSpy = vi.spyOn(haloRT!, 'dispose');
    const haloSetSizeSpy = vi.spyOn(haloRT!, 'setSize');
    const staticDisposeSpy = vi.spyOn(packedStaticTarget!, 'dispose');
    const staticSetSizeSpy = vi.spyOn(packedStaticTarget!, 'setSize');

    // Switch to Ultra: staticTown and haloRT must be disposed and never resized on window resize.
    view.setPower?.(powerProfile('ultra', false));
    expect(haloDisposeSpy).toHaveBeenCalledTimes(1);
    expect(staticDisposeSpy).toHaveBeenCalledTimes(1);
    view.resize(1000, 700);
    expect(haloSetSizeSpy).not.toHaveBeenCalled();
    expect(staticSetSizeSpy).not.toHaveBeenCalled();

    view.dispose();
  });

  it('tracks isCameraMoving(), supports setPower(skipApply), and scales interactively without FBO reallocation', () => {
    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const view = createTownView(makeCanvas(800, 600), { packed: false, power: powerProfile('ultra', false) });
    expect(view.isCameraMoving()).toBe(false);
    expect(view.isInteractiveDown()).toBe(false);

    // setPower with skipApply: true skips redundant renderer.setSize, then setQuality(0) applies once.
    rendererLog.setSizeCalls = 0;
    view.setPower?.(powerProfile('balanced', false), { skipApply: true });
    expect(rendererLog.setSizeCalls).toBe(0);
    view.setQuality?.(0);
    expect(rendererLog.setSizeCalls).toBe(1);

    // Trigger camera motion via orbit -> isCameraMoving() is true while damping.
    view.orbit(20, 0);
    expect(view.isCameraMoving()).toBe(true);

    rendererLog.setSizeCalls = 0;
    rendererLog.setPixelRatioCalls = 0;

    // Frame 1 at t=1000 starts motion timer; interactiveDown still false.
    view.render(makeSignals(1.0));
    expect(view.isInteractiveDown()).toBe(false);

    // Sustained motion > 120ms enables interactiveDown with ZERO swapchain/FBO reallocations.
    nowMs = 1150;
    view.orbit(15, 0);
    rendererLog.renderedTargets = [];
    view.render(makeSignals(1.05));
    expect(view.isInteractiveDown()).toBe(true);
    expect(rendererLog.setSizeCalls).toBe(0);
    expect(rendererLog.setPixelRatioCalls).toBe(0);

    // Sub-viewport was scaled to 1.5 / 2.0 = 0.75 (1200x900 inside 1600x1200 FBO) with scissorTest enabled.
    const townDraw = rendererLog.renderedTargets.find((rt) => rt !== null && rt.width === 1600 && rt.height === 1200);
    expect(townDraw).toBeDefined();
    expect(townDraw!.viewport.z).toBe(1200);
    expect(townDraw!.viewport.w).toBe(900);
    expect(townDraw!.scissorTest).toBe(true);

    // Cut camera to rest; 400ms later interactiveDown clears and viewport returns to full 1600x1200 without resizing.
    view.setCamera(view.getCamera());
    expect(view.isCameraMoving()).toBe(false);
    nowMs = 1200;
    view.render(makeSignals(1.1));
    expect(view.isInteractiveDown()).toBe(true);
    nowMs = 1650;
    view.render(makeSignals(1.2));
    expect(view.isInteractiveDown()).toBe(false);
    expect(rendererLog.setSizeCalls).toBe(0);
    expect(rendererLog.setPixelRatioCalls).toBe(0);
    expect(townDraw!.viewport.z).toBe(1600);
    expect(townDraw!.viewport.w).toBe(1200);
    expect(townDraw!.scissorTest).toBe(false);

    view.dispose();
  });

  it('uploads dirty slotTex rows without synchronous gl.getParameter() calls', () => {
    const view = createTownView(makeCanvas(), { packed: false, power: powerProfile('balanced', false) });
    // First frame uploads initial full slot table.
    view.render(makeSignals(1.0));

    // Spawn a dynamic mesh and mutate its matrix to mark a row dirty.
    const box = new MeshBuilder({ ink: 'test' });
    box.box([0, 0, 0], [1, 1, 1]);
    const handle = view.stage.spawnMesh(
      box.build(),
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 3, 1],
    );
    handle.setMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 6, 1]);

    rendererLog.getParameterCalls = 0;
    rendererLog.texSubImage2DCalls = 0;
    rendererLog.bindTextureCalls = 0;
    rendererLog.pixelStoreiCalls = 0;

    view.render(makeSignals(1.016));

    expect(rendererLog.texSubImage2DCalls).toBeGreaterThan(0);
    expect(rendererLog.bindTextureCalls).toBeGreaterThan(0);
    expect(rendererLog.pixelStoreiCalls).toBe(3);
    expect(rendererLog.getParameterCalls).toBe(0);

    handle.release();
    view.dispose();
  });
});
