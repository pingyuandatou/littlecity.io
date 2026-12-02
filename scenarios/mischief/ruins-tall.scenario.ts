// Gallery (mischief, design section 13b): tall houses blown up. Nothing a
// blast took off may be left in the air (no sill, no window frame, no new
// rafter laid on a ledge), and where a destroyed column stands beside sound
// ones, the opened building shows its own inside wall, storey by storey,
// while it lies wrecked and while it is built back up.
//
// North row, west to east: blasted from the middle up, rubble from the
// ground, half-wrecked at the top, one column blasted from the middle up.
// Behind: the same one-column blast with its rubble being cleared. A sound
// tower to the south-east, to bomb by hand (?scenario=mischief-ruins-tall&mischief).

import { scenario } from '@/scenario';
import { packRuin } from '@/world/damage';
import { ruinBox } from './states';

const RUBBLE = packRuin({ stage: 3, cause: 'blast' });
const HALF = packRuin({ stage: 2, cause: 'blast' });
const CLEARING = packRuin({ stage: 3, cause: 'blast', mending: true, progress: 1 });

export default scenario({
  name: 'mischief-ruins-tall',
  seed: 2207,
  about: 'Tall houses blown up (from the middle up, from the ground, at the top, one column of one), and one being cleared: nothing left hanging in the air, the opened inside walled.',
  terrain(t) {
    t.rect(1, 1, 40, 30, 1);
  },
  build(b) {
    b.house(4, 10, { floors: 16, w: 3, d: 3, color: 2 });
    ruinBox(b, 4, 9, 10, 3, 3, 8, RUBBLE);
    b.house(12, 10, { floors: 16, w: 3, d: 3, color: 4 });
    ruinBox(b, 12, 1, 10, 3, 3, 16, RUBBLE);
    b.house(20, 10, { floors: 16, w: 3, d: 3, color: 5 });
    ruinBox(b, 20, 16, 10, 3, 3, 1, HALF);
    b.house(28, 10, { floors: 16, w: 3, d: 3, color: 0 });
    ruinBox(b, 30, 9, 10, 1, 3, 8, RUBBLE);
    b.house(28, 18, { floors: 16, w: 3, d: 3, color: 1 });
    ruinBox(b, 30, 9, 18, 1, 3, 8, CLEARING);
    b.house(35, 25, { floors: 16, w: 3, d: 3, color: 3 });
  },
  cameras: [
    { name: 'west', yaw: 45, pitch: 30, zoom: 1.6, target: [10, 6, 12] },
    { name: 'east', yaw: 45, pitch: 30, zoom: 1.6, target: [26, 6, 12] },
    { name: 'opened', yaw: 60, pitch: 25, zoom: 3.5, target: [30, 9, 11.5] },
    { name: 'clearing', yaw: 60, pitch: 25, zoom: 3.5, target: [30, 9, 19.5] },
    { name: 'top', yaw: 30, pitch: 22, zoom: 3, target: [6, 9, 12] },
  ],
});
