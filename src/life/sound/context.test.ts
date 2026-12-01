import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdAudio, releaseAudio, resumeSharedAudio, suspendSharedAudio } from './context';
import { SOUND_KEY } from './volume';

let made = 0;
let closed = 0;
let suspended = 0;
let resumed = 0;
class Fake {
  state: AudioContextState = 'running';
  constructor() {
    made++;
  }
  suspend() {
    suspended++;
    this.state = 'suspended';
    return Promise.resolve();
  }
  resume() {
    resumed++;
    this.state = 'running';
    return Promise.resolve();
  }
  close() {
    closed++;
    this.state = 'closed';
    return Promise.resolve();
  }
}

afterEach(() => {
  // Let go of anything a test left held, so the module state starts clean.
  releaseAudio();
  releaseAudio();
  releaseAudio();
  vi.unstubAllGlobals();
  made = 0;
  closed = 0;
  suspended = 0;
  resumed = 0;
});

describe('shared audio context', () => {
  it('three holders share one context', () => {
    vi.stubGlobal('AudioContext', Fake);
    const a = holdAudio();
    expect(holdAudio()).toBe(a);
    expect(holdAudio()).toBe(a);
    expect(made).toBe(1);
  });

  it('closes only when the last holder lets go', () => {
    vi.stubGlobal('AudioContext', Fake);
    holdAudio();
    holdAudio();
    releaseAudio();
    expect(closed).toBe(0);
    releaseAudio();
    expect(closed).toBe(1);
  });

  it('a fresh context after every holder released it', () => {
    vi.stubGlobal('AudioContext', Fake);
    const first = holdAudio();
    releaseAudio();
    const second = holdAudio();
    expect(made).toBe(2);
    expect(second).not.toBe(first);
    expect(second.state).not.toBe('closed');
  });

  it('suspends a running context on hidden and resumes it when visible with sound on', () => {
    vi.stubGlobal('AudioContext', Fake);
    const ac = holdAudio();
    suspendSharedAudio();
    expect(suspended).toBe(1);
    expect(ac.state).toBe('suspended');
    resumeSharedAudio();
    expect(resumed).toBe(1);
    expect(ac.state).toBe('running');
  });

  it('does not resume if context was already suspended before hiding', () => {
    vi.stubGlobal('AudioContext', Fake);
    const ac = holdAudio();
    void ac.suspend();
    suspended = 0;
    suspendSharedAudio();
    expect(suspended).toBe(0);
    resumeSharedAudio();
    expect(resumed).toBe(0);
    expect(ac.state).toBe('suspended');
  });

  it('does not resume when sound is turned off in storage', () => {
    vi.stubGlobal('AudioContext', Fake);
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => (k === SOUND_KEY ? 'off' : null) } });
    const ac = holdAudio();
    suspendSharedAudio();
    expect(suspended).toBe(1);
    resumeSharedAudio();
    expect(resumed).toBe(0);
    expect(ac.state).toBe('suspended');
  });

  it('is a safe no-op when no context is held', () => {
    expect(() => suspendSharedAudio()).not.toThrow();
    expect(() => resumeSharedAudio()).not.toThrow();
  });
});
