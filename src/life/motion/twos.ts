// "On twos" (see ../MOTION.md): poses are redrawn MOTION.poseFps times a
// second (12), like drawn animation shot two frames to a drawing. Travel
// (where a thing is along its path) stays smooth; what is stepped is the
// drawing of the thing: a wing beat, a bob, a turning sail, a puff's shape.
//
// Two ways to use it:
//
//   onTwos(seconds, phase)     for a pose that is a pure function of time:
//                              the time of the drawing now showing.
//   const tw = new Twos(phase) for a pose that is integrated (a wheel with
//   const step = tw.tick(dt)   inertia): `step` is 0 between drawings and the
//                              whole time since the last drawing on a new one.
//
// `phase` (0..1, from the item's seed) spreads things over the twelve slots,
// so a street of chimneys does not all redraw on the same frame: it reads as
// many hands drawing, and it spreads the work.

import { MOTION } from '@/style/animation';
import { lifeIdleSync } from '../quality';

/** The time of the drawing that is showing at `seconds`. */
export function onTwos(seconds: number, phase = 0): number {
  if (lifeIdleSync()) return seconds;
  const fps = MOTION.poseFps;
  return (Math.floor(seconds * fps + phase) - phase) / fps;
}

export class Twos {
  private readonly phaseOffset: number;
  private acc: number;
  private carry = 0;
  private seeded: boolean;

  constructor(phase = 0) {
    // Start part-way to the first drawing, by the item's phase.
    const offset = ((phase % 1) + 1) % 1;
    this.phaseOffset = offset / MOTION.poseFps;
    this.acc = this.phaseOffset;
    this.seeded = offset > 0;
  }

  /** Call every frame. Returns the seconds to advance the pose by now: 0, or the time since the last drawing. */
  tick(dt: number): number {
    if (lifeIdleSync()) {
      // In 12–15 Hz idle viewing, every delivered frame IS an "on-twos" drawing: coalesce any
      // pending real elapsed time + dt so poses step cleanly on every tick without dropping frames
      // or double-stepping. Restore `phaseOffset` (with `seeded = false`) so exiting back to 60 Hz
      // active mode preserves each instance's stagger without adding phantom elapsed time.
      const step = this.carry + dt;
      this.carry = 0;
      this.acc = this.phaseOffset;
      this.seeded = false;
      return step > 0 ? step : 0;
    }
    this.acc += dt;
    this.carry += dt;
    // A hair of slack, so a 60 fps frame loop lands on every fifth frame and not sometimes the sixth.
    if (this.acc < 1 / MOTION.poseFps - 1e-4) return 0;
    const step = this.seeded ? this.acc : this.carry;
    this.acc = 0;
    this.carry = 0;
    this.seeded = false;
    return step;
  }
}
