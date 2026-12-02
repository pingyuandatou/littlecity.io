// The slot table (Look, Stage 1): one row per thing that can move. Pure
// data; the view uploads `data` as a float texture and the vertex shader
// reads a vertex's slot from it (see pool.ts for the `slot` attribute).
//
// A slot holds a 3 × 4 world matrix and the four free numbers of
// InstanceHandle.setParams. Slot 0 is the identity with default params and
// is what all baked, static geometry uses. Lifting a structure out of its
// chunk for a landing bounce is therefore just "point its vertices at a
// fresh slot": no geometry is rebuilt and no draw call is added.
//
// Texture layout: SLOT_COLS slots per row, 4 texels per slot:
//   texel 0–2  rows of the matrix: [m0 m4 m8 m12], [m1 m5 m9 m13], [m2 m6 m10 m14]
//   texel 3    params a, b, c, d

import type { Mat4Like } from '@/core/mat4';

export const SLOT_COLS = 64;
export const SLOT_TEXELS = 4;
/** Texture width in texels. */
export const SLOT_WIDTH = SLOT_COLS * SLOT_TEXELS;
const FLOATS = SLOT_TEXELS * 4;

/**
 * By convention a = glow (1 = lit as the time of day says, 0 = off), b = sway phase; c and d belong to the
 * part. A negative `a` is the view's own: it marks a ghost slot, drawn by the overlay pass.
 */
export const SLOT_GROUNDED = 0;
export const SLOT_AIR = 1;
export const SLOT_LIFTED = 2;
export type SlotKind = typeof SLOT_GROUNDED | typeof SLOT_AIR | typeof SLOT_LIFTED;

export const DEFAULT_PARAMS: readonly [number, number, number, number] = [1, 0, 0, 0];

export class SlotTable {
  rows = 4;
  data = new Float32Array(this.rows * SLOT_WIDTH * 4);
  /** Goes up when `data` is replaced by a larger array (the texture must be recreated). */
  generation = 0;
  /** Set whenever `data` changes; the view clears it after uploading. */
  dirty = true;
  /**
   * Set whenever something that stands in the grounding picture moved, appeared or vanished (not for
   * params, and not for slots allocated `aloof`); the view clears it.
   */
  moved = true;
  /** Set when a lifted structure moved (a landing bounce): its grounding must follow at once. */
  urgent = true;
  /** World-unit error budget for routine grounded-prop moves (0 = strict exact touch). */
  private groundTolerance = 0;
  private free: number[] = [];
  private next = 1;
  /** The true matrix of each slot (12 floats), kept while a slot is hidden. */
  private matrix = new Float32Array(this.rows * SLOT_COLS * 12);
  /** 1 once setMatrix() has explicitly placed this slot since alloc/reset. */
  private placed = new Uint8Array(this.rows * SLOT_COLS);
  /** Matrix of each grounded slot at the last grounding bake, for drift-free threshold checks. */
  private baked = new Float32Array(this.rows * SLOT_COLS * 12);
  private bakedValid = new Uint8Array(this.rows * SLOT_COLS);
  /** Local bounding radius of each slot's mesh (world units), used with groundTolerance. */
  private radius = new Float32Array(this.rows * SLOT_COLS);
  private hidden = new Uint8Array(this.rows * SLOT_COLS);
  /** Slots of things that are kept out of the grounding picture (actors, spawned things). */
  private aloof = new Uint8Array(this.rows * SLOT_COLS);
  /** What moving a slot means for the grounding picture: SLOT_GROUNDED, SLOT_AIR or SLOT_LIFTED. */
  private kind = new Uint8Array(this.rows * SLOT_COLS);
  /** One byte per texture row (64 slots/row) set when `data` in that row changed. */
  private dirtyRows = new Uint8Array(this.rows);

  constructor() {
    this.radius.fill(0.35);
    this.reset(0);
  }

  get capacity(): number {
    return this.rows * SLOT_COLS;
  }
  /** Slots handed out and not yet freed. */
  get used(): number {
    return this.next - 1 - this.free.length;
  }

  /** `aloof`: this slot's movements never mark the table `moved` (it is not in the grounding picture). */
  alloc(aloof = false): number {
    const slot = this.free.pop() ?? this.next++;
    if (slot >= this.capacity) this.grow();
    this.aloof[slot] = aloof ? 1 : 0;
    this.reset(slot);
    return slot;
  }

  release(slot: number): void {
    if (slot <= 0) return;
    this.reset(slot);
    this.free.push(slot);
  }

  setGroundTolerance(tolerance: number): void {
    this.groundTolerance = tolerance > 0 ? tolerance : 0;
  }

  setRadius(slot: number, r: number): void {
    if (slot <= 0 || slot >= this.capacity) return;
    this.radius[slot] = r > 0 ? r : 0.35;
  }

  /** Snapshots all currently visible grounded slot matrices as the reference for the last ground bake. */
  snapshotGround(): void {
    const n = this.next;
    for (let s = 1; s < n; s++) {
      if (this.aloof[s] || this.kind[s] !== SLOT_GROUNDED || this.hidden[s]) continue;
      const k = s * 12;
      for (let i = 0; i < 12; i++) this.baked[k + i] = this.matrix[k + i]!;
      this.bakedValid[s] = 1;
    }
  }

  /** Coalesces dirty texture rows into minimal `[startRow, rowCount]` spans and clears dirty state. */
  takeDirtyRows(): [startRow: number, rowCount: number][] {
    const spans: [number, number][] = [];
    const dr = this.dirtyRows;
    let start = -1;
    for (let r = 0; r < this.rows; r++) {
      if (dr[r]) {
        dr[r] = 0;
        if (start < 0) start = r;
      } else if (start >= 0) {
        spans.push([start, r - start]);
        start = -1;
      }
    }
    if (start >= 0) spans.push([start, this.rows - start]);
    this.dirty = false;
    return spans;
  }

  setMatrix(slot: number, m: Mat4Like): void {
    const k = slot * 12;
    const t = this.matrix;
    const m0 = Math.fround(m[0]!), m1 = Math.fround(m[4]!), m2 = Math.fround(m[8]!), m3 = Math.fround(m[12]!);
    const m4 = Math.fround(m[1]!), m5 = Math.fround(m[5]!), m6 = Math.fround(m[9]!), m7 = Math.fround(m[13]!);
    const m8 = Math.fround(m[2]!), m9 = Math.fround(m[6]!), m10 = Math.fround(m[10]!), m11 = Math.fround(m[14]!);
    if (
      this.placed[slot] &&
      this.kind[slot] !== SLOT_LIFTED &&
      t[k] === m0 && t[k + 1] === m1 && t[k + 2] === m2 && t[k + 3] === m3 &&
      t[k + 4] === m4 && t[k + 5] === m5 && t[k + 6] === m6 && t[k + 7] === m7 &&
      t[k + 8] === m8 && t[k + 9] === m9 && t[k + 10] === m10 && t[k + 11] === m11
    ) {
      return;
    }
    this.placed[slot] = 1;
    t[k] = m0; t[k + 1] = m1; t[k + 2] = m2; t[k + 3] = m3;
    t[k + 4] = m4; t[k + 5] = m5; t[k + 6] = m6; t[k + 7] = m7;
    t[k + 8] = m8; t[k + 9] = m9; t[k + 10] = m10; t[k + 11] = m11;
    if (!this.hidden[slot]) this.write(slot);
  }

  /**
   * SLOT_AIR: the slot draws only things the grounding picture leaves out (birds in flight, smoke):
   * moving it does not make the picture stale. SLOT_LIFTED: a structure out of its chunk, whose
   * shade must follow it frame by frame. Reset to SLOT_GROUNDED on alloc and release.
   */
  setKind(slot: number, kind: SlotKind): void {
    this.kind[slot] = kind;
  }

  setVisible(slot: number, visible: boolean): void {
    if (!!this.hidden[slot] === !visible) return;
    this.hidden[slot] = visible ? 0 : 1;
    this.bakedValid[slot] = 0;
    if (visible) this.write(slot, true);
    else {
      // A zero matrix collapses every vertex of the slot to one point: nothing is drawn.
      this.data.fill(0, slot * FLOATS, slot * FLOATS + 12);
      this.markDirty(slot);
      this.touch(slot, true);
    }
  }

  isVisible(slot: number): boolean {
    return !this.hidden[slot];
  }

  setParams(slot: number, a: number, b = 0, c = 0, d = 0): void {
    const k = slot * FLOATS + 12;
    const t = this.data;
    const fa = Math.fround(a), fb = Math.fround(b), fc = Math.fround(c), fd = Math.fround(d);
    if (t[k] === fa && t[k + 1] === fb && t[k + 2] === fc && t[k + 3] === fd) return;
    t[k] = fa; t[k + 1] = fb; t[k + 2] = fc; t[k + 3] = fd;
    this.markDirty(slot);
  }

  private markDirty(slot: number): void {
    this.dirty = true;
    this.dirtyRows[slot >> 6] = 1;
  }

  private write(slot: number, forceGround = false): void {
    // By hand: some hundreds a frame, and a subarray is an object each time.
    const from = this.matrix, to = this.data;
    for (let i = 0, a = slot * 12, b = slot * FLOATS; i < 12; i++) to[b + i] = from[a + i]!;
    this.markDirty(slot);
    this.touch(slot, forceGround);
  }

  private touch(slot: number, force = false): void {
    if (this.aloof[slot]) return;
    const k = this.kind[slot];
    if (k === SLOT_AIR) return;
    if (k === SLOT_LIFTED) {
      this.moved = true;
      this.urgent = true;
      return;
    }
    if (force || this.groundTolerance <= 0 || !this.bakedValid[slot]) {
      this.moved = true;
      return;
    }
    const off = slot * 12;
    const m = this.matrix;
    const b = this.baked;
    const dx = m[off + 3]! - b[off + 3]!;
    const dy = m[off + 7]! - b[off + 7]!;
    const dz = m[off + 11]! - b[off + 11]!;
    const r = this.radius[slot]!;
    const rotXZ =
      r *
      Math.max(
        Math.hypot(m[off]! - b[off]!, m[off + 8]! - b[off + 8]!),
        Math.hypot(m[off + 1]! - b[off + 1]!, m[off + 9]! - b[off + 9]!),
        Math.hypot(m[off + 2]! - b[off + 2]!, m[off + 10]! - b[off + 10]!),
      );
    const rotY =
      r *
      Math.max(
        Math.abs(m[off + 4]! - b[off + 4]!),
        Math.abs(m[off + 5]! - b[off + 5]!),
        Math.abs(m[off + 6]! - b[off + 6]!),
      );
    const tol = this.groundTolerance;
    if (Math.hypot(dx, dz) + rotXZ > tol || Math.abs(dy) + rotY > tol * 0.6) {
      this.moved = true;
    }
  }

  private reset(slot: number): void {
    const k = slot * 12;
    this.matrix.fill(0, k, k + 12);
    this.matrix[k] = 1;
    this.matrix[k + 5] = 1;
    this.matrix[k + 10] = 1;
    this.placed[slot] = 0;
    this.bakedValid[slot] = 0;
    this.radius[slot] = 0.35;
    this.hidden[slot] = 0;
    this.kind[slot] = SLOT_GROUNDED;
    this.write(slot, true);
    this.data.set(DEFAULT_PARAMS, slot * FLOATS + 12);
  }

  private grow(): void {
    this.rows *= 2;
    const data = new Float32Array(this.rows * SLOT_WIDTH * 4);
    data.set(this.data);
    this.data = data;
    const matrix = new Float32Array(this.capacity * 12);
    matrix.set(this.matrix);
    this.matrix = matrix;
    const placed = new Uint8Array(this.capacity);
    placed.set(this.placed);
    this.placed = placed;
    const baked = new Float32Array(this.capacity * 12);
    baked.set(this.baked);
    this.baked = baked;
    const bakedValid = new Uint8Array(this.capacity);
    bakedValid.set(this.bakedValid);
    this.bakedValid = bakedValid;
    const radius = new Float32Array(this.capacity);
    radius.fill(0.35);
    radius.set(this.radius);
    this.radius = radius;
    const hidden = new Uint8Array(this.capacity);
    hidden.set(this.hidden);
    this.hidden = hidden;
    const aloof = new Uint8Array(this.capacity);
    aloof.set(this.aloof);
    this.aloof = aloof;
    const kind = new Uint8Array(this.capacity);
    kind.set(this.kind);
    this.kind = kind;
    const dirtyRows = new Uint8Array(this.rows);
    dirtyRows.fill(1);
    this.dirtyRows = dirtyRows;
    this.generation++;
    this.dirty = true;
  }
}
