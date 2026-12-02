import { SOUND_VOLUME_DEFAULT, SOUND_VOLUME_KEY, readVolume, soundOn } from './volume';

// The town, the fires and the raids all make sound, and building an AudioContext
// costs tens of milliseconds inside the player's first tap. They share one, so
// that cost is paid once; it closes when the last of them lets go.
let ac: AudioContext | null = null;
let holders = 0;
let suspendedByHidden = false;

export function holdAudio(): AudioContext {
  if (!ac || ac.state === 'closed') {
    ac = new AudioContext();
    suspendedByHidden = false;
  }
  holders++;
  return ac;
}

export function releaseAudio(): void {
  if (holders === 0) return;
  holders--;
  if (holders === 0 && ac) {
    suspendedByHidden = false;
    void ac.close();
    ac = null;
  }
}

/** Suspends the shared AudioContext while the tab is hidden so Web Audio stops mixing in the background. */
export function suspendSharedAudio(): void {
  if (!ac || ac.state === 'closed') return;
  if (ac.state === 'running') {
    suspendedByHidden = true;
    void ac.suspend().catch(() => undefined);
  }
}

/** Resumes the shared AudioContext when the tab is visible again, if it was running before and sound is enabled. */
export function resumeSharedAudio(): void {
  if (!suspendedByHidden) return;
  suspendedByHidden = false;
  if (!ac || ac.state === 'closed' || !soundOn() || readVolume(SOUND_VOLUME_KEY, SOUND_VOLUME_DEFAULT) <= 0) return;
  if (ac.state === 'suspended') void ac.resume().catch(() => undefined);
}
