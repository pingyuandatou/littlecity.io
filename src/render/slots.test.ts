import { describe, expect, test } from 'vitest';
import { identity, multiply, rotationY, translation } from '@/core/mat4';
import { airborne, isAirMesh, MIST } from '@/gen/airborne';
import { MeshBuilder, PATTERN } from '@/gen/mesh';
import { SLOT_AIR, SLOT_COLS, SLOT_LIFTED, SlotTable } from './slots';

describe('what makes the grounding picture stale', () => {
  test('a grounded slot moving sets moved; an air slot does not; a lifted one is urgent', () => {
    const t = new SlotTable();
    const grounded = t.alloc();
    const air = t.alloc();
    const lifted = t.alloc();
    t.setKind(air, SLOT_AIR);
    t.setKind(lifted, SLOT_LIFTED);
    t.moved = t.urgent = false;
    t.setMatrix(air, translation(1, 2, 3));
    t.setVisible(air, false);
    expect(t.moved).toBe(false);
    t.setMatrix(grounded, translation(1, 0, 0));
    expect([t.moved, t.urgent]).toEqual([true, false]);
    t.moved = false;
    t.setMatrix(lifted, identity());
    expect([t.moved, t.urgent]).toEqual([true, true]);
    // A freed slot forgets it was in the air.
    t.release(air);
    const again = t.alloc();
    expect(again).toBe(air);
    t.moved = false;
    t.setMatrix(again, translation(0, 1, 0));
    expect(t.moved).toBe(true);
  });

  test('a mesh is air only when every vertex is airborne, mist or a beam', () => {
    const b = new MeshBuilder();
    b.setPattern(MIST).box([0, 0, 0], [1, 1, 1]);
    expect(isAirMesh(b.build())).toBe(true);
    b.setPattern(airborne(PATTERN.cloth)).box([2, 0, 0], [3, 1, 1]);
    expect(isAirMesh(b.build())).toBe(true);
    b.setPattern(PATTERN.none).box([4, 0, 0], [5, 1, 1]);
    expect(isAirMesh(b.build())).toBe(false);
    expect(isAirMesh(new MeshBuilder().build())).toBe(false);
  });

  test('exact float32 equality skips redundant setMatrix writes and takeDirtyRows coalesces spans', () => {
    const t = new SlotTable();
    const s1 = t.alloc(true);
    // Force slots into row 0 and row 2 (leaving row 1 untouched)
    const extras: number[] = [];
    for (let i = 0; i < SLOT_COLS * 2; i++) extras.push(t.alloc(true));
    const sRow2 = extras[extras.length - 1]!;
    t.takeDirtyRows();
    expect(t.dirty).toBe(false);

    const m = translation(3.5, 1.25, -4.75);
    t.setMatrix(s1, m);
    expect(t.dirty).toBe(true);
    expect(t.takeDirtyRows()).toEqual([[0, 1]]);
    expect(t.dirty).toBe(false);

    // Writing the exact same matrix again is a no-op
    t.setMatrix(s1, m);
    expect(t.dirty).toBe(false);
    expect(t.takeDirtyRows()).toEqual([]);

    // Dirtying row 0 and row 2 yields two separate 1-row spans (skipping clean row 1)
    t.setMatrix(s1, translation(4, 1, -4));
    t.setMatrix(sRow2, translation(1, 2, 3));
    expect(t.takeDirtyRows()).toEqual([
      [0, 1],
      [2, 1],
    ]);
  });

  test('groundTolerance suppresses in-place grazer rotation while catching drift, grabs, and visibility flips', () => {
    const t = new SlotTable();
    t.setGroundTolerance(0.24);
    const grazer = t.alloc(false);
    t.setRadius(grazer, 0.25);
    const base = translation(10, 1, 10);
    t.setMatrix(grazer, base);
    t.moved = false;
    t.snapshotGround();

    // Small in-place Y-axis turns stay within 0.24 world-unit XZ budget and zero Y change
    t.setMatrix(grazer, multiply(base, rotationY(0.4)));
    expect(t.moved).toBe(false);
    t.setMatrix(grazer, multiply(base, rotationY(0.7)));
    expect(t.moved).toBe(false);
    // Texture data IS still dirty so the visual turn renders cleanly
    expect(t.dirty).toBe(true);

    // Grabbed/moved significantly past tolerance triggers ground bake immediately
    t.setMatrix(grazer, translation(10.5, 1, 10));
    expect(t.moved).toBe(true);

    // After re-baking, toggling visibility always triggers grounding even at the same matrix
    t.moved = false;
    t.snapshotGround();
    t.setVisible(grazer, false);
    expect(t.moved).toBe(true);
    t.moved = false;
    t.setVisible(grazer, true);
    expect(t.moved).toBe(true);
  });
});
