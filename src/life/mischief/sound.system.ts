// Mischief, heard (design section 13b). Owner: Mischief.
//
// A crackle that swells with how much is burning, a hiss while hoses play
// on a fire, the alarm bell rung when a fire starts, the fuse's fizz, a
// deep drawn-out BOOM and a splash for a bomb in the sea. Off until the
// player turns sound on (the same switch as the rest of the town's sound).

import { hash, rand } from '@/core/rand';
import { defineSystem, type LifeStage } from '../api';
import { noiseBuffer, pop, strike } from '../sound/synth';
import { holdAudio, releaseAudio } from '../sound/context';
import { SOUND_VOLUME_DEFAULT, SOUND_VOLUME_EVENT, SOUND_VOLUME_KEY, readVolume, soundOn } from '../sound/volume';
import { mischiefOf, type Director } from './director';
import { ufosOf } from './ufo.system';

/** The master level with the player's volume for sounds on it (the menu's slider). */
const level = (): number => 0.5 * readVolume(SOUND_VOLUME_KEY, SOUND_VOLUME_DEFAULT);

interface FireLoop {
  src: AudioBufferSourceNode;
  gain: GainNode;
  last: number;
  quietFor: number;
}
interface UfoLoop {
  humOsc: OscillatorNode;
  wob: OscillatorNode;
  hum: GainNode;
  rayOsc: OscillatorNode;
  ray: GainNode;
  lastHum: number;
  lastRay: number;
  lastFreq: number;
  quietFor: number;
}
interface Audio {
  ac: AudioContext;
  master: GainNode;
  noise: AudioBuffer;
  fire: FireLoop | null;
  water: FireLoop | null;
  ufo: UfoLoop | null;
}
interface State {
  d: Director;
  /** The UFOs' phases last frame (a zip as one shoots off), and the stage they are found on. */
  ufoPhases: Map<number, string>;
  /** When the next zip may sound. */
  zipAt: number;
  stage: LifeStage;
  wanted: boolean;
  audio: Audio | null;
  off: (() => void)[];
  crackleIn: number;
  bellUntil: number;
  bellAt: number;
  n: number;
}

/**
 * Townspeople going up in the air: short rising "whoa!"s, each its own pitch and moment, from `from` seconds
 * on (the nuke's after its flash), a few each.
 */
function yelps(a: Audio, n: number, from: number, seed: number): void {
  const t0 = a.ac.currentTime + from;
  for (let i = 0; i < n; i++) {
    const at = t0 + rand(seed, 'yelp-at', i) * (n > 4 ? 1.1 : 0.3);
    const f = 420 + rand(seed, 'yelp-f', i) * 380;
    const o = a.ac.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(f, at);
    o.frequency.exponentialRampToValueAtTime(f * 1.9, at + 0.12);
    o.frequency.exponentialRampToValueAtTime(f * 1.4, at + 0.3);
    const g = a.ac.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.05, at + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.32);
    o.connect(g).connect(a.master);
    o.start(at);
    o.stop(at + 0.35);
  }
}

const hasAudio = (): boolean => typeof window !== 'undefined' && typeof (window as { AudioContext?: unknown }).AudioContext === 'function';

function stopNoiseLoop(loop: FireLoop | null): null {
  if (!loop) return null;
  try {
    loop.src.stop();
  } catch {
    // Already stopped.
  }
  loop.src.disconnect();
  loop.gain.disconnect();
  return null;
}

function stopUfoLoop(loop: UfoLoop | null): null {
  if (!loop) return null;
  for (const osc of [loop.humOsc, loop.wob, loop.rayOsc]) {
    try {
      osc.stop();
    } catch {
      // Already stopped.
    }
    osc.disconnect();
  }
  loop.hum.disconnect();
  loop.ray.disconnect();
  return null;
}

function ensureFireLoop(a: Audio): FireLoop {
  if (a.fire) return a.fire;
  const src = a.ac.createBufferSource();
  src.buffer = a.noise;
  src.loop = true;
  const band = a.ac.createBiquadFilter();
  band.type = 'bandpass';
  band.frequency.value = 1400;
  band.Q.value = 0.6;
  const gain = a.ac.createGain();
  gain.gain.value = 0;
  src.connect(band).connect(gain).connect(a.master);
  src.start();
  return (a.fire = { src, gain, last: 0, quietFor: 0 });
}

function ensureWaterLoop(a: Audio): FireLoop {
  if (a.water) return a.water;
  const src = a.ac.createBufferSource();
  src.buffer = a.noise;
  src.loop = true;
  src.playbackRate.value = 1.3;
  const high = a.ac.createBiquadFilter();
  high.type = 'highpass';
  high.frequency.value = 2600;
  const gain = a.ac.createGain();
  gain.gain.value = 0;
  src.connect(high).connect(gain).connect(a.master);
  src.start(0, 0.4);
  return (a.water = { src, gain, last: 0, quietFor: 0 });
}

function ensureUfoLoop(a: Audio): UfoLoop {
  if (a.ufo) return a.ufo;
  const humOsc = a.ac.createOscillator();
  humOsc.type = 'triangle';
  humOsc.frequency.value = 92;
  const wob = a.ac.createOscillator();
  wob.frequency.value = 5.5;
  const wobDepth = a.ac.createGain();
  wobDepth.gain.value = 9;
  wob.connect(wobDepth).connect(humOsc.frequency);
  const hum = a.ac.createGain();
  hum.gain.value = 0;
  humOsc.connect(hum).connect(a.master);
  humOsc.start();
  wob.start();
  const rayOsc = a.ac.createOscillator();
  rayOsc.type = 'sine';
  rayOsc.frequency.value = 300;
  const ray = a.ac.createGain();
  ray.gain.value = 0;
  rayOsc.connect(ray).connect(a.master);
  rayOsc.start();
  return (a.ufo = { humOsc, wob, hum, rayOsc, ray, lastHum: 0, lastRay: 0, lastFreq: 300, quietFor: 0 });
}

function start(st: State): void {
  if (st.audio) {
    void st.audio.ac.resume();
    st.audio.master.gain.setTargetAtTime(level(), st.audio.ac.currentTime, 0.15);
    return;
  }
  const ac = holdAudio();
  const master = ac.createGain();
  master.gain.value = level();
  master.connect(ac.destination);
  const noise = noiseBuffer(ac, 0x6d15);
  // Continuous disaster loops (fire crackle, water hiss, UFO hum/ray) are created on demand
  // and torn down once quiet so an idle town keeps zero mischief audio nodes running.
  st.audio = { ac, master, noise, fire: null, water: null, ufo: null };
}

/** A UFO shooting off: a quick rising zip. */
function zip(a: Audio): void {
  const t = a.ac.currentTime;
  const o = a.ac.createOscillator();
  o.type = 'sawtooth';
  o.frequency.setValueAtTime(220, t);
  o.frequency.exponentialRampToValueAtTime(1800, t + 0.35);
  const g = a.ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.06, t + 0.03);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
  o.connect(g).connect(a.master);
  o.start(t);
  o.stop(t + 0.42);
}

/** A bang: a thump that drops in pitch, under a burst of rumbling noise. */
function boom(a: Audio, big: number): void {
  const { ac, master } = a;
  const t = ac.currentTime;
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(110, t);
  osc.frequency.exponentialRampToValueAtTime(28, t + 0.7);
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.6 * big, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
  osc.connect(g).connect(master);
  osc.start(t);
  osc.stop(t + 1.3);
  const src = ac.createBufferSource();
  src.buffer = a.noise;
  const low = ac.createBiquadFilter();
  low.type = 'lowpass';
  low.frequency.setValueAtTime(1800, t);
  low.frequency.exponentialRampToValueAtTime(120, t + 1.4);
  const ng = ac.createGain();
  ng.gain.setValueAtTime(0.0001, t);
  ng.gain.exponentialRampToValueAtTime(0.5 * big, t + 0.015);
  ng.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
  src.connect(low).connect(ng).connect(master);
  src.start(t, 0.2);
  src.stop(t + 1.7);
}

/**
 * The nuke going off (after the beat of silence the warning leaves): a sharp crack with the flash, a deep
 * rolling boom arriving with the shockwave a moment later, and a long low rumble under the rising cloud.
 */
function nukeBang(a: Audio): void {
  const { ac, master } = a;
  const t = ac.currentTime;
  const burst = (at: number, filter: BiquadFilterType, f0: number, f1: number, peak: number, attack: number, len: number, offset: number): void => {
    const src = ac.createBufferSource();
    src.buffer = a.noise;
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = filter;
    f.frequency.setValueAtTime(f0, at);
    f.frequency.exponentialRampToValueAtTime(f1, at + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(peak, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + len);
    src.connect(f).connect(g).connect(master);
    src.start(at, offset);
    src.stop(at + len + 0.05);
  };
  // The crack.
  burst(t, 'highpass', 2400, 900, 0.7, 0.004, 0.18, 0.1);
  // The boom, with the shockwave.
  const boomAt = t + 0.22;
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(72, boomAt);
  osc.frequency.exponentialRampToValueAtTime(22, boomAt + 2.2);
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, boomAt);
  g.gain.exponentialRampToValueAtTime(1.1, boomAt + 0.05);
  g.gain.exponentialRampToValueAtTime(0.0001, boomAt + 2.6);
  osc.connect(g).connect(master);
  osc.start(boomAt);
  osc.stop(boomAt + 2.7);
  burst(boomAt, 'lowpass', 1100, 70, 0.9, 0.03, 3.2, 0.3);
  // The rumble under the cloud.
  const src = ac.createBufferSource();
  src.buffer = a.noise;
  src.loop = true;
  src.playbackRate.value = 0.5;
  const low = ac.createBiquadFilter();
  low.type = 'lowpass';
  low.frequency.value = 130;
  const rg = ac.createGain();
  rg.gain.setValueAtTime(0.0001, boomAt);
  rg.gain.exponentialRampToValueAtTime(0.45, boomAt + 1.2);
  rg.gain.setValueAtTime(0.45, boomAt + 3);
  rg.gain.exponentialRampToValueAtTime(0.0001, boomAt + 14);
  src.connect(low).connect(rg).connect(master);
  src.start(boomAt, 0.7);
  src.stop(boomAt + 14.1);
}

/** Thunder with a lightning strike: a sharp crack, then a short rolling rumble. */
function thunder(a: Audio): void {
  const { ac, master } = a;
  const t = ac.currentTime;
  const burst = (at: number, type: BiquadFilterType, f0: number, f1: number, peak: number, attack: number, len: number, offset: number): void => {
    const src = ac.createBufferSource();
    src.buffer = a.noise;
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, at);
    f.frequency.exponentialRampToValueAtTime(f1, at + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(peak, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + len);
    src.connect(f).connect(g).connect(master);
    src.start(at, offset);
    src.stop(at + len + 0.05);
  };
  burst(t, 'highpass', 3000, 1200, 0.45, 0.003, 0.14, 0.05);
  burst(t + 0.05, 'lowpass', 900, 80, 0.5, 0.06, 1.9, 0.4);
}

/** The nuke coming: a siren rising and falling and a whistle dropping in pitch, both cut off as it lands (it goes off on landing, so nothing overlaps the bang). */
function nukeWarning(a: Audio, fall: number): void {
  const { ac, master } = a;
  const t = ac.currentTime;
  const siren = ac.createOscillator();
  siren.type = 'triangle';
  for (let i = 0; i < 3; i++) {
    siren.frequency.setValueAtTime(420, t + i * 0.9);
    siren.frequency.linearRampToValueAtTime(780, t + i * 0.9 + 0.45);
    siren.frequency.linearRampToValueAtTime(420, t + i * 0.9 + 0.9);
  }
  const sg = ac.createGain();
  sg.gain.setValueAtTime(0.0001, t);
  sg.gain.exponentialRampToValueAtTime(0.06, t + 0.2);
  // Both stop just short of the landing, which is the bang.
  const end = Math.max(0.6, fall - 0.08);
  sg.gain.setValueAtTime(0.06, Math.max(t + 0.25, t + end - 0.3));
  sg.gain.exponentialRampToValueAtTime(0.0001, t + end);
  siren.connect(sg).connect(master);
  siren.start(t);
  siren.stop(t + end + 0.02);
  // The whistle: from high to low over the fall.
  const whistle = ac.createOscillator();
  whistle.type = 'sine';
  whistle.frequency.setValueAtTime(2200, t + 0.4);
  whistle.frequency.exponentialRampToValueAtTime(380, t + end);
  const wg = ac.createGain();
  wg.gain.setValueAtTime(0.0001, t + 0.4);
  wg.gain.exponentialRampToValueAtTime(0.05, t + 0.8);
  wg.gain.setValueAtTime(0.05, t + end - 0.08);
  wg.gain.exponentialRampToValueAtTime(0.0001, t + end);
  whistle.connect(wg).connect(master);
  whistle.start(t + 0.4);
  whistle.stop(t + end + 0.02);
}

export default defineSystem<State>({
  id: 'mischief.sound',
  order: 101,
  create(ctx) {
    const st: State = { stage: ctx.stage, ufoPhases: new Map(), zipAt: 0, d: mischiefOf(ctx.stage), wanted: false, audio: null, off: [], crackleIn: 0, bellUntil: 0, bellAt: 0, n: 0 };
    if (!hasAudio()) return st;
    st.wanted = soundOn();
    const gesture = (): void => {
      if (st.wanted && !st.audio) start(st);
    };
    const toggle = (e: Event): void => {
      st.wanted = (e as CustomEvent<boolean>).detail === true;
      if (st.wanted) start(st);
      else if (st.audio) st.audio.master.gain.setTargetAtTime(0, st.audio.ac.currentTime, 0.15);
    };
    window.addEventListener('pointerdown', gesture);
    window.addEventListener('keydown', gesture);
    const volume = (e: Event): void => {
      const a = st.audio;
      if (a && st.wanted) a.master.gain.setTargetAtTime(0.5 * (e as CustomEvent<number>).detail, a.ac.currentTime, 0.08);
    };
    window.addEventListener('lc:sound', toggle);
    window.addEventListener(SOUND_VOLUME_EVENT, volume);
    st.off.push(
      () => window.removeEventListener(SOUND_VOLUME_EVENT, volume),
      () => window.removeEventListener('pointerdown', gesture),
      () => window.removeEventListener('keydown', gesture),
      () => window.removeEventListener('lc:sound', toggle),
      st.d.on((e) => {
        const a = st.audio;
        if (!a || !st.wanted) return;
        if (e.type === 'drop' && e.bomb.nuke) nukeWarning(a, e.bomb.fall);
        else if (e.type === 'strike') thunder(a);
        else if (e.type === 'lit') st.bellUntil = Math.max(st.bellUntil, a.ac.currentTime + 4);
        else if (e.type === 'blast') {
          if (e.nuke) nukeBang(a);
          else if (e.blast.water) pop(a.ac, a.master, a.noise, 0.25, 0.3);
          else boom(a, 1);
          // Blown about (design section 13b): a little chorus of yelps on the way up.
          if (!e.blast.water) yelps(a, e.nuke ? 9 : 3, e.nuke ? 0.35 : 0.05, e.bomb);
        } else if (e.type === 'knock') pop(a.ac, a.master, a.noise, 0.18, (st.n++ % 5) * 0.2);
        else if (e.type === 'mend') strike(a.ac, a.master, 330, 'plank', 0.06);
      }),
    );
    return st;
  },
  update(st, dt) {
    const a = st.audio;
    if (!a || !st.wanted) return;
    const t = a.ac.currentTime;
    // How much is burning, and how many hoses are at work.
    let heat = 0;
    for (const b of st.d.engine.burning()) heat += b.intensity;
    let hoses = 0;
    for (const b of st.d.brigades?.values() ?? []) hoses += b.aim.size;
    const fireTarget = heat > 0 ? Math.min(0.09, 0.02 * Math.sqrt(heat)) : 0;
    if (fireTarget > 0) {
      const fl = ensureFireLoop(a);
      fl.quietFor = 0;
      if (Math.abs(fireTarget - fl.last) > 1e-4) {
        fl.last = fireTarget;
        fl.gain.gain.setTargetAtTime(fireTarget, t, 0.3);
      }
    } else if (a.fire) {
      if (a.fire.last !== 0) {
        a.fire.last = 0;
        a.fire.gain.gain.setTargetAtTime(0, t, 0.3);
      }
      a.fire.quietFor += dt;
      if (a.fire.quietFor >= 1.2) a.fire = stopNoiseLoop(a.fire);
    }
    const waterTarget = hoses > 0 ? Math.min(0.05, 0.018 * hoses) : 0;
    if (waterTarget > 0) {
      const wl = ensureWaterLoop(a);
      wl.quietFor = 0;
      if (Math.abs(waterTarget - wl.last) > 1e-4) {
        wl.last = waterTarget;
        wl.gain.gain.setTargetAtTime(waterTarget, t, 0.3);
      }
    } else if (a.water) {
      if (a.water.last !== 0) {
        a.water.last = 0;
        a.water.gain.gain.setTargetAtTime(0, t, 0.3);
      }
      a.water.quietFor += dt;
      if (a.water.quietFor >= 1.2) a.water = stopNoiseLoop(a.water);
    }
    // Crackles: little pops now and then, more for a bigger fire.
    st.crackleIn -= dt;
    if (heat > 0.05 && st.crackleIn <= 0) {
      st.crackleIn = 0.05 + rand(hash(st.n++), 'crackle') * (0.5 / Math.min(4, 1 + heat));
      pop(a.ac, a.master, a.noise, Math.min(0.06, 0.02 + heat * 0.005), (st.n % 9) * 0.11);
    }
    // The UFO: one hum while any is about (however many), one beam tone rising while any lifts somebody, a zip as one shoots off.
    const ufos = st.stage ? ufosOf(st.stage) : null;
    let about = 0, beaming = 0;
    const saucers = ufos?.saucers ?? [];
    if (saucers.length > 0 || st.ufoPhases.size > 0) {
      const live = new Set<number>();
      for (const u of saucers) {
        live.add(u.n);
        if (u.phase !== 'gone' && u.phase !== 'done') about++;
        if (u.beam > 0.05) beaming = Math.max(beaming, u.phase === 'lift' ? Math.min(1, u.t / 3) : 0.3);
        const was = st.ufoPhases.get(u.n);
        // (Many going at once: a zip at most every 0.3 s, never a pile of them.)
        if (was !== u.phase && (u.phase === 'away' || u.phase === 'leave') && t >= st.zipAt) {
          zip(a);
          st.zipAt = t + 0.3;
        }
        st.ufoPhases.set(u.n, u.phase);
      }
      for (const n of [...st.ufoPhases.keys()]) if (!live.has(n)) st.ufoPhases.delete(n);
    }
    const humTarget = about > 0 ? 0.035 : 0;
    const rayTarget = beaming > 0 ? 0.03 : 0;
    const rayFreq = 300 + beaming * 500;
    if (humTarget > 0 || rayTarget > 0) {
      const ul = ensureUfoLoop(a);
      ul.quietFor = 0;
      if (Math.abs(humTarget - ul.lastHum) > 1e-4) {
        ul.lastHum = humTarget;
        ul.hum.gain.setTargetAtTime(humTarget, t, 0.25);
      }
      if (Math.abs(rayTarget - ul.lastRay) > 1e-4) {
        ul.lastRay = rayTarget;
        ul.ray.gain.setTargetAtTime(rayTarget, t, 0.12);
      }
      if (Math.abs(rayFreq - ul.lastFreq) > 0.5) {
        ul.lastFreq = rayFreq;
        ul.rayOsc.frequency.setTargetAtTime(rayFreq, t, 0.2);
      }
    } else if (a.ufo) {
      if (a.ufo.lastHum !== 0) {
        a.ufo.lastHum = 0;
        a.ufo.hum.gain.setTargetAtTime(0, t, 0.25);
      }
      if (a.ufo.lastRay !== 0) {
        a.ufo.lastRay = 0;
        a.ufo.ray.gain.setTargetAtTime(0, t, 0.12);
      }
      a.ufo.quietFor += dt;
      if (a.ufo.quietFor >= 1.0) a.ufo = stopUfoLoop(a.ufo);
    }
    // The alarm bell: a quick ding-ding while a fire has just started.
    if (t < st.bellUntil && t >= st.bellAt) {
      st.bellAt = t + 0.42;
      strike(a.ac, a.master, 880, 'bell', 0.05);
    }
  },
  dispose(st) {
    for (const off of st.off) off();
    if (st.audio) {
      st.audio.fire = stopNoiseLoop(st.audio.fire);
      st.audio.water = stopNoiseLoop(st.audio.water);
      st.audio.ufo = stopUfoLoop(st.audio.ufo);
      releaseAudio();
    }
    st.audio = null;
  },
});
