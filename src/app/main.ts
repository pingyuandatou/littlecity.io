// The app: wiring and the main loop (CONTRACTS section 12). Owner: Interface.
//
//   world → staged resolve → view → life, once per edit (src/app/game.ts)
//   signals.advance → resolver.poll → life.update → view.render, once per frame
//
// Which town opens:
//   #t=<code>          a share link: that town, as a copy (design section 15)
//   ?scenario=<name>   a scenario (never saved)
//   ?seed=<n>          a fresh island with that seed (&gen=1 for the first island generator)
//   otherwise          the autosaved town, or a fresh island
//
// How sharp the page is drawn governs itself (src/render/quality.ts): it starts at the sharpest the
// screen allows (a step below, on a big 1x screen) and steps down only while frames are slow or uneven. ?quality=<level> holds a level (0
// the sharpest); under automation (browser tests, captures) the sharpest is held unless
// ?quality=auto. ?ink=full|half fixes the ink and the pixel ratio as before. A small touch screen
// also gets a smaller crowd in life; ?density=1|2|3 (the highest rule tier that dresses the town)
// overrides it.
//
// Seasons and weather (design section 13a) run by themselves; ?season=spring|summer|autumn|winter|
// festival|<year 0..1> and ?weather=auto|clear|cloudy|rain|storm|fog|wind|snow hold them (a scenario
// can name them too), and &settle=1 brings the weather in at once (settled snow included).
//
// The words are in the player's language (src/i18n): ?lang=en|zh|es|fr|pt|ja|ko|de|tr shows one without remembering it.
//
// window.__lc is the debug handle browser tests and the console use.

import { sceneNote, type SceneNote } from './scene-note';
import { createStatsStrip } from '@/ui/stats/strip';
import { createStatsWatch } from '@/ui/stats/watch';
import { hash } from '@/core/rand';
import type { Edit, Terrain, World } from '@/core/world';
import type { LifeRuntime } from '@/life/api';
import { createLife } from '@/life/runtime';
import { mischiefGap, mischiefOf } from '@/life/mischief/director';
import { raidsOf } from '@/life/raid/raids';
import { applyCalendar } from '@/life/season';
import { createSignals, type TownSignals } from '@/life/signals';
import { createTownView, type CameraPose } from '@/render/index';
import type { TownView } from '@/render/api';
import { columnTops, fitTops } from '@/render/camera';
import {
  createFramePacer,
  createLoopScheduler,
  defaultPowerMode,
  isPowerMode,
  POWER_KEY,
  powerProfile,
  type FrameScheduleDecision,
  type LoopScheduler,
  type LoopState,
  type PowerMode,
  type PowerProfile,
} from '@/render/power';
import { createGovernor, deviceLevel, startLevel, type Governor } from '@/render/quality';
import { resumeSharedAudio, suspendSharedAudio } from '@/life/sound/context';
import { MUSIC_VOLUME_DEFAULT, MUSIC_VOLUME_EVENT, MUSIC_VOLUME_KEY, readVolume } from '@/life/sound/volume';
import { createPace } from './pace';
import type { ShapePlan } from '@/resolve/plan';
import { buildScenario, scenarioResolveOptions, type CameraSpec, type Scenario } from '@/scenario';
import { generateTerrain, initialWorld, NEW_ISLAND_GEN, terrainOf, type TerrainGen } from '@/terrain/terrain';
import { download, townFromHash, townPicture } from '@/ui/files';
import { dressDue, onlyStartingTrees } from '@/ui/growth';
import { isPhone } from '@/ui/dom';
import { createInterface, type Interface } from '@/ui/interface';
import { isTall, loadTown } from '@/world/save';
import { setLifeIdleSync, setLifeLow } from '@/life/quality';
import { createAutosave } from './autosave';
import { createGame, type GameStart } from './game';
import { createMusic } from './music';
import { browserLibrary } from './library';
import { createKeeper, ID_KEY } from './towns';
import { dismissLoader } from './loader';
import { currentLang, LANG_KEY, loadLanguage, pickLang, t, type Lang } from '@/i18n';
import { festivalStyleFor, setFestivalStyle } from '@/style/festival-style';

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** A new island: the newest generator (design section 6), unless the URL asks for the first (tests pin it). */
function freshIsland(seed: number, pinned?: TerrainGen): GameStart {
  const gen: TerrainGen = pinned ?? (new URLSearchParams(location.search).get('gen') === '1' ? 1 : NEW_ISLAND_GEN);
  const terrain = generateTerrain(seed, gen);
  return { terrain, world: initialWorld(seed, terrain, gen) };
}
/** A saved or shared town: on the island its own generator made (World.terrainGen; absent = 1). */
const townOf = (world: World): GameStart => ({ world, terrain: terrainOf(world) });
const newSeed = (): number => hash(Date.now() | 0, 'island', Math.floor(Math.random() * 0x7fffffff)) | 0;

// ── which language (src/i18n) ────────────────────────────────────────────
// Before anything says a word: ?lang= (a preview), the player's choice in the menu, the browser's languages.
await loadLanguage(pickLang({ param: new URLSearchParams(location.search).get('lang'), chosen: storage()?.getItem(LANG_KEY), browser: navigator.languages ?? [navigator.language], path: location.pathname }));
// The festival the winter brings follows the language: the Spring Festival for Chinese speakers.
setFestivalStyle(festivalStyleFor(currentLang()));
// The tab's name in the player's language (a link shared in another opens with that language's title).
document.title = t('Little City: A hand-drawn city builder in your browser');

// ── which town ───────────────────────────────────────────────────────────
const params = new URLSearchParams(location.search);
const scenarioName = params.get('scenario');
const seedParam = params.get('seed');
// The scenarios are fetched only when one is asked for. Never import them at the top of this file: some
// (scenarios/core/grown-*) plan a whole town as they load, and all of them together were four fifths of
// the page's start on a slow phone, for players who never see one (tests/e2e/start.e2e.test.ts).
let scn: Scenario | undefined = scenarioName ? (await import('@/scenario/discover')).findScenario(scenarioName) : undefined;
if (scenarioName && !scn) console.warn(`no scenario named '${scenarioName}'`);

// My towns (src/app/towns.ts): the keeper files the saved town in the library before anything can be saved over it.
/** The town on screen, once the game exists (the keeper asks before it does). */
let gameNow: { readonly world: World; readonly terrain: Terrain } | null = null;
/** Something of the player's is on the island: more than its starting trees, or reshaped land. */
const isTown = (w: World): boolean => (w.terrainEdits?.size ?? 0) > 0 || !onlyStartingTrees(w, gameNow?.world === w ? gameNow.terrain : terrainOf(w));
const keeper = createKeeper({
  storage: storage(),
  library: browserLibrary(storage()).then((r) => r.library),
  worth: isTown,
  onTrouble: () => ui?.feedback.toast(t('My towns could not be written just now. The town you are on is still saved.')),
});

const saved = scn || seedParam !== null ? null : loadTown(storage());
const shared = townFromHash(location.hash);
/** A shared town opened by someone who has a town of their own: shown, but not saved over theirs until they say so. */
let visiting = false;
let start: GameStart;
let scenarioCamera: CameraSpec | undefined;
if (shared?.ok) {
  start = townOf(shared.world);
  visiting = saved !== null;
  scn = undefined;
} else if (scn) {
  const built = buildScenario(scn);
  start = { world: built.world, terrain: built.terrain, resolve: scenarioResolveOptions(scn) };
  scenarioCamera = built.cameras[0];
} else if (saved) {
  start = townOf(saved);
  keeper.current = keeper.savedId;
} else {
  start = freshIsland(seedParam !== null ? Number(seedParam) | 0 : newSeed());
}

// ── device settings ──────────────────────────────────────────────────────
const automated = (navigator as { webdriver?: boolean }).webdriver === true;
const inkParam = params.get('ink');
const densityParam = Number(params.get('density'));
const density = densityParam === 1 || densityParam === 2 || densityParam === 3 ? densityParam : undefined;
/** The town with the decoration density (rule tiers) asked for in the URL, if any. */
const tiered = (s: GameStart): GameStart => (density === undefined ? s : { ...s, resolve: { ...s.resolve, maxTier: density } });

// ── power & thermal tier (src/render/power.ts) ───────────────────────────
const powerParam = params.get('power');
const savedPower = storage()?.getItem(POWER_KEY);
let powerMode: PowerMode = isPowerMode(powerParam)
  ? powerParam
  : isPowerMode(savedPower)
    ? savedPower
    : defaultPowerMode(automated);
const fpsParam = Number(params.get('fps'));
const fpsOverride = params.has('fps') && Number.isFinite(fpsParam) && fpsParam > 0 ? fpsParam : null;
const phone = isPhone();
let currentPowerProfile = powerProfile(powerMode, phone);
type ExtendedTownView = TownView & {
  isCameraMoving?(): boolean;
  isInteractiveDown?(): boolean;
  setPower?(profile: PowerProfile, opts?: { skipApply?: boolean }): void;
};
type ExtendedGovernor = Governor & {
  readonly stable?: boolean;
  skipFrames?(n: number): void;
  setInteractiveDown?(active: boolean): void;
  softenLockout?(): void;
};
type CreateGovernorFn = (
  levels: number,
  start?: number,
  rough?: (level: number) => boolean,
  opts?: { software?: boolean },
) => ExtendedGovernor;
const SOFTWARE_GPU = /swiftshader|llvmpipe|softpipe|basic render|software/i;

const pacer = createFramePacer(currentPowerProfile, fpsOverride);
let scheduler: LoopScheduler | null = null;
let singleWakePending = false;
function wakeLoop(kind: 'active' | 'single' = 'active'): void {
  if (kind === 'active') {
    singleWakePending = false;
    pacer.touch(performance.now());
  } else {
    singleWakePending = true;
  }
  scheduler?.wake(kind);
}

// ── the parts ────────────────────────────────────────────────────────────
const canvas = document.getElementById('town') as HTMLCanvasElement;
// ?draw=packed or ?draw=plain: how the town's target is laid out (src/render/packed.ts), for the tests.
const drawParam = params.get('draw');
const view = createTownView(canvas, {
  ink: inkParam === 'full' || inkParam === 'half' ? inkParam : 'auto',
  ...(drawParam === 'packed' || drawParam === 'plain' ? { packed: drawParam === 'packed' } : {}),
  power: currentPowerProfile,
});
const viewExt = view as ExtendedTownView;
let signals: TownSignals = createSignals(start.world.seed);
applyCalendar(signals, params.get('season') ?? scn?.season, params.get('weather') ?? scn?.weather, params.get('settle') === '1' || (scn !== undefined && (scn.season !== undefined || scn.weather !== undefined)));
let life: LifeRuntime = createLife(view.stage, signals);
let ui: Interface | null = null;
let note: SceneNote | null = null;
const statsWatch = createStatsWatch({ shape: () => game.shape });
let statsStrip: ReturnType<typeof createStatsStrip> | null = null;
/** The numbers on screen: on, except on a phone, where there is no room for them; the player's own choice (the menu) either way. */
const STATS_KEY = 'little-city.stats';
let statsOn = (storage()?.getItem(STATS_KEY) ?? (isPhone() ? 'off' : 'on')) === 'on';

const autosave = createAutosave({
  storage: storage(),
  world: () => game.world,
  write: (w) => keeper.save(w),
  onFail: () => ui?.feedback.toast(t('This browser will not let the town be saved, so it lasts only until you close the page.')),
});
autosave.enabled = !scn && !visiting;

/**
 * Frames still to come whose length says nothing of how fast the page is drawn: the town was just
 * resolved or rebuilt (an edit, its dressing). The quality governor leaves them out.
 */
let busyFrames = 0;
let lastDressed = -Infinity;
/** What the last dressing took, ms (while a town grows or burns, a dear one comes less often). */
let dressCost = 0;
/** Mischief's edit is being shown: its changed buildings are redrawn a few a frame, not all in this one. */
let fromMischief = false;
let ghostQueued = false;
/** The dressed town is ready and the loading drawing is to go once it has been drawn. */
let loaderDue = false;
const BUSY_FRAMES = 3;
/** Milliseconds of the page's own work on the town since the last frame began. */
let townWork = 0;
/** Milliseconds the last frame's drawing spent building mischief's waiting rebuilds. */
let spreadWork = 0;
/** When the dressing is worked out: at once, or on a slow device a little after the edit is drawn. */
const pace = createPace();

const game = createGame(tiered(start), {
  // CONTRACTS section 12: setTown before life.sync, so the instances exist.
  show(shape: ShapePlan, landed: Edit | null, more?: readonly Edit[]) {
    const t = performance.now();
    busyFrames = BUSY_FRAMES;
    pace.shown();
    // Mischief's edits are spread over frames. The player's own (a click, a growth piece) draws what it
    // changed and leaves mischief's waiting rebuilds waiting. Undo, redo, abort and a new town draw all now.
    view.setTown(shape, null, { spread: fromMischief || (landed !== null ? 'waiting' : false) });
    life.sync({ shape, dressing: null });
    for (const e of landed ? [landed, ...(more ?? [])] : []) {
      if (e.type === 'placeBlock') signals.emit('blockLanded', e.cell);
      if (e.type === 'eraseBlock') signals.emit('blockRemoved', e.cell);
    }
    townWork += performance.now() - t;
  },
  changed() {
    ui?.sync();
    autosave.schedule();
    wakeLoop('active');
  },
});

gameNow = game;

// Mischief (design section 13b): what it does reaches the town as ordinary edits, one undo step per act.
// The background piano: the page's, not a town's (it plays on through a new island).
const music = createMusic();

const mischief = mischiefOf(view.stage);
/** What writing one of mischief's edits into the town costs here, ms (smoothed): the town worked out again, redrawn, life told. */
let mischiefCost = 0;
/** Runs one of mischief's edits with its rebuilds spread over frames. */
const spreading = (run: () => void): void => {
  fromMischief = true;
  const t = performance.now();
  try {
    run();
  } finally {
    fromMischief = false;
    mischiefCost = mischiefCost * 0.7 + (performance.now() - t) * 0.3;
    mischief.editGap = mischiefGap(mischiefCost);
  }
};
mischief.connect({
  begin: () => game.begin(),
  apply: (edits) => spreading(() => game.editAll(edits)),
  end: () => game.end(),
  abort: () => void game.abort(),
  edit: (edits) => spreading(() => game.editAll(edits)),
  amend: (edits) => spreading(() => game.amend(edits)),
});

/** A different town: life and the signals start over with its seed; the held time of day carries across. */
function open(next: GameStart): void {
  const holding = signals.holding;
  mischief.detach();
  const { seasonHolding, weatherHolding } = signals;
  life.dispose();
  // A new island must not wait out the old one's dressing interval and show its props meanwhile.
  lastDressed = -Infinity;
  pace.reset();
  signals = createSignals(next.world.seed);
  signals.hold(holding);
  if (seasonHolding !== 'run') signals.holdSeason(seasonHolding);
  if (weatherHolding !== 'auto') signals.holdWeather(weatherHolding);
  life = createLife(view.stage, signals);
  game.restart(tiered(next));
}

/** A picture of the town on screen for My towns, if it is a kept town. */
function snap(): void {
  if (!autosave.enabled || keeper.current === null) return;
  const pic = townPicture(canvas, render);
  if (pic) keeper.thumb(pic);
}
/** Before the town on screen gives way to another: its last edits saved, its picture taken. */
function leaving(): void {
  if (!autosave.enabled) return;
  autosave.flush();
  snap();
}
/** The world when the last growth finished: growing again over it is another try, not a new town. */
let grownWorld: World | null = null;
const fileName = (name: string): string => `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'my-town'}.littlecity`;

function leaveSpecialTown(): void {
  scn = undefined;
  visiting = false;
  autosave.enabled = true;
  if (location.search || location.hash) history.replaceState(null, '', location.pathname);
}

function resize(): void {
  view.resize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
  wakeLoop('active');
}
window.addEventListener('resize', resize);
resize();
const opening = view.getCamera();
/** The whole-island view a new island opens on (Escape with nothing open glides back to it). */
function homeCamera(): CameraPose {
  const c = opening;
  // A phone held upright: pull back so the island's width fits the screen.
  const home = window.innerWidth < window.innerHeight ? { ...c, zoom: Math.max(0.7, c.zoom * Math.min(1, (window.innerWidth / window.innerHeight) * 1.05)) } : c;
  // A town taller than the old 32 storeys: drawn back and lifted until its tops are in the picture too.
  return isTall(game.world) ? fitTops(home, columnTops(game.world.blocks.keys()), canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight) : home;
}
view.setCamera(scenarioCamera ?? homeCamera());

function render(): void {
  view.render(signals);
}

ui = createInterface({
  view,
  game,
  visiting: () => visiting,
  language: {
    current: currentLang,
    // The town is saved, the choice remembered, and the page opened again in the new language (the
    // interface is built once, in one language). A ?lang= in the address would win, so it goes.
    choose(lang: Lang) {
      try {
        storage()?.setItem(LANG_KEY, lang);
      } catch {
        // not remembered: this page still changes
      }
      autosave.flush();
      const url = new URL(location.href);
      url.searchParams.set('lang', lang);
      if (storage()?.getItem(LANG_KEY) === lang) url.searchParams.delete('lang');
      // The same address with a #town in it would only move to the anchor: reload it.
      if (url.toString() === location.href) location.reload();
      else location.replace(url.toString());
    },
  },
  stats: {
    get on() {
      return statsOn;
    },
    set(on) {
      statsOn = on;
      statsStrip?.hide(!on);
      try {
        storage()?.setItem(STATS_KEY, on ? 'on' : 'off');
      } catch {
        // No storage: the choice lasts until the page closes.
      }
    },
  },
  power: () => powerMode,
  setPower: (next) => setPowerMode(next),
  wake: (kind) => wakeLoop(kind),
  time: {
    get holding() {
      return signals.holding;
    },
    hold: (mode) => {
      signals.hold(mode);
      wakeLoop('active');
    },
    get phase() {
      return signals.time.phase;
    },
    glide: (mode) => {
      signals.glideTime(mode);
      wakeLoop('active');
    },
    scrub: (phase) => {
      signals.scrubTime(phase);
      wakeLoop('active');
    },
  },
  seasons: {
    get seasonHolding() {
      return signals.seasonHolding;
    },
    holdSeason: (mode) => {
      signals.holdSeason(mode);
      wakeLoop('active');
    },
    get year() {
      return signals.season.year;
    },
    glideSeason: (mode) => {
      signals.glideSeason(mode);
      wakeLoop('active');
    },
    scrubYear: (year) => {
      signals.scrubYear(year);
      wakeLoop('active');
    },
    get weatherHolding() {
      return signals.weatherHolding;
    },
    holdWeather: (mode) => {
      signals.holdWeather(mode);
      wakeLoop('active');
    },
  },
  renderNow: render,
  homeCamera,
  newIsland(seed) {
    leaving();
    keeper.detach();
    leaveSpecialTown();
    // A seed found for a kind of island (src/terrain/kinds.ts) was found on the newest generator.
    open(seed === undefined ? freshIsland(newSeed()) : freshIsland(seed, NEW_ISLAND_GEN));
  },
  openTown(world) {
    leaving();
    keeper.detach();
    leaveSpecialTown();
    open(townOf(world));
    autosave.schedule();
    ui?.feedback.toast(t('Town opened. It is in My towns now too.'));
  },
  growing(name, regrow) {
    // Grown over a town built by hand: that town stays as it was in My towns, and this is a new one.
    if (!regrow && autosave.enabled && game.world !== grownWorld && isTown(game.world)) {
      leaving();
      keeper.detach();
    }
    keeper.suggestName(name);
  },
  grown() {
    grownWorld = game.world;
  },
  towns: {
    async list() {
      leaving();
      const towns = await keeper.list();
      return { towns, current: autosave.enabled ? keeper.current : null };
    },
    open(id) {
      leaving();
      const result = keeper.open(id);
      if (!result.ok) return result.reason;
      leaveSpecialTown();
      open(townOf(result.world));
      return null;
    },
    rename: (id, name) => keeper.rename(id, name),
    remove: (id) => keeper.remove(id),
    download(id) {
      void keeper.list().then((all) => {
        const town = all.find((t) => t.id === id);
        if (town) download(new Blob([town.code], { type: 'text/plain' }), fileName(town.name));
      });
    },
  },
});
if (keeper.savedUnreadable) ui.feedback.toast(t('Your last town could not be opened by this version of Little City. It is kept safe in My towns.'));

const gpu = view.gpu?.() ?? '';

// ── share links ──────────────────────────────────────────────────────────
if (shared && !shared.ok) {
  // A broken link: say so plainly and leave the player's own town as it is (plan Review Focus 2).
  ui.feedback.toast(shared.reason);
  history.replaceState(null, '', location.pathname + location.search);
} else if (shared?.ok && visiting) {
  ui.feedback.banner(t('This is a town someone shared with you.'), [
    {
      label: t('Keep it as mine'),
      primary: true,
      run() {
        keeper.detach();
        leaveSpecialTown();
        autosave.schedule();
      },
    },
    {
      label: t('Back to my town'),
      run() {
        leaveSpecialTown();
        const mine = loadTown(storage());
        keeper.current = mine ? storage()?.getItem(ID_KEY) || null : null;
        open(mine ? townOf(mine) : freshIsland(newSeed()));
      },
    },
  ]);
} else if (shared?.ok) {
  // Nobody's town is at stake: the copy simply becomes the player's town.
  leaveSpecialTown();
  autosave.schedule();
}

window.addEventListener('pagehide', () => autosave.flush());

// ── focus & activity tracking (four-state foreground scheduler) ──────────
let focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
if (!focused) pacer.idleNow(performance.now());
window.addEventListener('focus', () => {
  focused = true;
  wakeLoop('active');
});
window.addEventListener('blur', () => {
  focused = false;
  pacer.idleNow(performance.now());
});
const touchActivity = (): void => {
  wakeLoop('active');
};
window.addEventListener('pointerdown', touchActivity, { passive: true });
window.addEventListener(
  'pointermove',
  (e) => {
    if (e.buttons > 0 || e.pointerType === 'touch') wakeLoop('active');
  },
  { passive: true },
);
window.addEventListener('wheel', touchActivity, { passive: true });
window.addEventListener('touchstart', touchActivity, { passive: true });
window.addEventListener('touchmove', touchActivity, { passive: true });
window.addEventListener('keydown', touchActivity, { passive: true });

// ── how sharp ────────────────────────────────────────────────────────────
const qualityParam = params.get('quality');
// Where it starts: a big screen that would be drawn at four times its pixels starts a step down
// (startLevel), a device that says it is a weak one lower (deviceLevel), and a browser that has been
// here before where it ended up last time (the governor tries a step up when frames are fast).
// ('lc:quality' remembered levels that a frame-rate cap or a passing stall had sent a device to: not read any more.)
const QUALITY_KEY = 'lc:quality.2';
let qualities: { pixelRatio: number; superSample: number; halfInk: boolean; rough?: true }[] = [];
/** Levels differ by power mode and screen: a level is remembered for this mode and pixel ratio. */
let qualityScreen = '';
let governor: ExtendedGovernor | null = null;
let persistedLevel = -1;

function rememberLevel(level: number): void {
  if (persistedLevel === level) return;
  persistedLevel = level;
  try {
    storage()?.setItem(QUALITY_KEY, `${qualityScreen}:${level}`);
  } catch {
    // Storage full or refused: it finds its level again next time.
  }
}

function setupQuality(useRemembered: boolean, forceApply = false): void {
  qualities = view.quality?.().levels ?? [];
  const levelCount = qualities.length || 1;
  qualityScreen = `${powerMode}-${levelCount}@${window.devicePixelRatio}`;
  if (qualityParam !== null && qualityParam !== 'auto') {
    const pinned = Math.max(0, Math.min(levelCount - 1, Number(qualityParam) | 0));
    view.setQuality?.(pinned);
    setLifeLow(qualities[pinned]?.rough === true);
    governor = null;
    persistedLevel = pinned;
    return;
  }
  const governed = levelCount > 1 && (qualityParam === 'auto' || (qualityParam === null && !automated));
  let firstLevel = 0;
  if (governed) {
    let remembered = 0;
    if (useRemembered) {
      const [screen, level] = (storage()?.getItem(QUALITY_KEY) ?? '').split(':');
      if (screen === qualityScreen) remembered = Math.max(0, Math.min(levelCount - 1, Number(level) | 0));
    }
    firstLevel = Math.max(
      startLevel(qualities, canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight),
      deviceLevel(qualities, { gpu, memory: (navigator as { deviceMemory?: number }).deviceMemory }),
      remembered,
    );
  }
  if (forceApply || firstLevel > 0) view.setQuality?.(firstLevel);
  setLifeLow(qualities[firstLevel]?.rough === true);
  persistedLevel = firstLevel;
  governor = governed
    ? (createGovernor as CreateGovernorFn)(levelCount, firstLevel, (i) => qualities[i]?.rough === true, {
        software: SOFTWARE_GPU.test(gpu),
      })
    : null;
}

function setPowerMode(next: PowerMode): void {
  if (!isPowerMode(next)) return;
  powerMode = next;
  try {
    storage()?.setItem(POWER_KEY, next);
  } catch {
    // Storage full or refused: the choice lasts until the page closes.
  }
  currentPowerProfile = powerProfile(next, phone);
  viewExt.setPower?.(currentPowerProfile, { skipApply: true });
  pacer.setProfile(currentPowerProfile);
  busyFrames = BUSY_FRAMES;
  setupQuality(false, true);
  wakeLoop('active');
}

setupQuality(true);

let lastCamYaw = NaN;
let lastCamPitch = NaN;
let lastCamZoom = NaN;
let lastCamTx = NaN;
let lastCamTy = NaN;
let lastCamTz = NaN;

// ── the frame loop (Active VSync <-> Idle Timer <-> Deep-Sleep <-> Hidden) ─
let last = performance.now();
let prevLoopState: LoopState = document.visibilityState === 'hidden' ? 'hidden' : 'active';
let sleepStartedAt = -Infinity;
let musicSuspendedBySleep = false;

function suspendSleepAudio(now: number): void {
  if (sleepStartedAt === -Infinity) sleepStartedAt = now;
  suspendSharedAudio();
  if (!musicSuspendedBySleep && music.volume > 0) {
    musicSuspendedBySleep = true;
    window.dispatchEvent(new CustomEvent(MUSIC_VOLUME_EVENT, { detail: 0 }));
  }
}

function resumeSleepAudio(now: number): void {
  if (sleepStartedAt !== -Infinity) {
    if (now - sleepStartedAt >= 60_000) governor?.softenLockout?.();
    sleepStartedAt = -Infinity;
  }
  resumeSharedAudio();
  if (musicSuspendedBySleep) {
    musicSuspendedBySleep = false;
    window.dispatchEvent(new CustomEvent(MUSIC_VOLUME_EVENT, { detail: readVolume(MUSIC_VOLUME_KEY, MUSIC_VOLUME_DEFAULT) }));
  }
}

const loopScheduler = createLoopScheduler({
  now: () => performance.now(),
  scheduleRaf: (cb) => requestAnimationFrame(cb),
  cancelRaf: (id) => cancelAnimationFrame(id),
  scheduleTimer: (cb, ms) => window.setTimeout(cb, ms),
  cancelTimer: (id) => window.clearTimeout(id),
  onFrame: frame,
});
scheduler = loopScheduler;

function startLoop(): void {
  last = performance.now();
  pacer.reset(last);
  if (focused) pacer.touch(last);
  else pacer.idleNow(last);
  loopScheduler.start();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    prevLoopState = 'hidden';
    if (sleepStartedAt === -Infinity) sleepStartedAt = performance.now();
    loopScheduler.setHidden(true);
    leaving();
    suspendSharedAudio();
  } else if (document.visibilityState === 'visible') {
    last = performance.now();
    pacer.reset(last);
    if (focused) pacer.touch(last);
    else pacer.idleNow(last);
    resumeSleepAudio(last);
    loopScheduler.setHidden(false);
    loopScheduler.start();
  }
});

function frame(now: number, forced: boolean): FrameScheduleDecision {
  if (document.visibilityState === 'hidden') {
    prevLoopState = 'hidden';
    return { state: 'sleep', intervalMs: 0 };
  }

  const cam = view.getCamera();
  const camMoved =
    cam.yaw !== lastCamYaw ||
    cam.pitch !== lastCamPitch ||
    cam.zoom !== lastCamZoom ||
    cam.target[0] !== lastCamTx ||
    cam.target[1] !== lastCamTy ||
    cam.target[2] !== lastCamTz;
  const moving = camMoved || (viewExt.isCameraMoving?.() ?? false) || (ui?.fly.moving ?? false);
  const active =
    moving ||
    (ui?.growth.active ?? false) ||
    (ui?.pendingVisual ?? false) ||
    mischief.busy ||
    loaderDue ||
    (view.pending?.() ?? 0) > 0;

  if (!focused && !active) pacer.idleNow(now);

  const pacedActive = active || singleWakePending;
  const occluded = (ui?.occluded ?? false) && !active && !forced;
  const wantState = occluded ? 'sleep' : pacer.loopState(now, pacedActive);
  if (wantState === 'sleep' && !forced) {
    prevLoopState = 'sleep';
    suspendSleepAudio(now);
    return { state: 'sleep', intervalMs: 0 };
  }

  const due = pacer.shouldDraw(now, pacedActive);
  if (!forced && !due) {
    return { state: wantState, intervalMs: pacer.targetIntervalMs(now, pacedActive) };
  }
  singleWakePending = false;

  if (wantState === 'active' && prevLoopState !== 'active') {
    governor?.skipFrames?.(2);
  }
  if (loopScheduler.wokeFromSleep && now - last > 200) {
    // Returning from 0 Hz deep-sleep or hidden tab: reset frame baseline so dt/governor stay clean.
    last = now;
    if (!governor?.skipFrames) busyFrames = Math.max(busyFrames, 2);
  }

  lastCamYaw = cam.yaw;
  lastCamPitch = cam.pitch;
  lastCamZoom = cam.zoom;
  lastCamTx = cam.target[0];
  lastCamTy = cam.target[1];
  lastCamTz = cam.target[2];

  const real = Math.min(0.1, Math.max(0, (now - last) / 1000));
  const targetFps = pacer.targetFps(now, active);
  // In 12–15 Hz idle viewing, step "on-twos" poses cleanly in sync with every delivered frame;
  // resume normal staggered 60 Hz cadence immediately on any interaction or in ultra mode.
  setLifeIdleSync(!active && targetFps > 0 && targetFps <= 20);
  if (governor) {
    // Keep governor thresholds aligned with intentional frame pacing so 15/12fps idle never downgrades quality.
    governor.setTargetFrameMs?.(pacer.targetIntervalMs(now, pacedActive));
    governor.setInteractiveDown?.(viewExt.isInteractiveDown?.() ?? false);
    // A frame that built some of what mischief left waiting is judged without that work (a few ms, held to a
    // budget): it was left out altogether, and a fire lasts minutes, every frame of it with rebuilds waiting,
    // so a view too sharp to draw all those flames and ruins stayed too sharp until the fire was out.
    const next = governor.frame(now - last - spreadWork, moving, busyFrames > 0, townWork);
    if (next !== null) {
      view.setQuality?.(next);
      setLifeLow(qualities[next]?.rough === true);
    }
    if (governor.stable !== false) rememberLevel(governor.level);
  }
  townWork = 0;
  if (busyFrames > 0) busyFrames--;
  const dt = signals.advance((now - last) / 1000);
  last = now;
  // On a slow device the dressing waits for the piece to be drawn first, and takes only a share of the time;
  // and while a town grows it follows a few times a second, not after every piece.
  const dressFrom = performance.now();
  const ready = pace.due(dressFrom) && dressDue(now, lastDressed, (ui?.growth.active ?? false) || mischief.busy, dressCost) ? game.poll() : null;
  if (ready) {
    lastDressed = now;
    busyFrames = BUSY_FRAMES;
    view.setDressing(ready.dressing);
    life.sync(ready);
    view.drawSeen?.();
    ui?.dressed(ready.dressing, ready.shape);
    const t = performance.now();
    pace.done(t, t - dressFrom);
    dressCost = t - dressFrom;
    townWork += t - dressFrom;
    // The ghost's shaders are linked once, while idle, not on the first hover over the town.
    if (!ghostQueued) {
      ghostQueued = true;
      const prepare = (): void => view.prepareGhost?.();
      const idle = (globalThis as { requestIdleCallback?: (fn: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (idle) idle(prepare, { timeout: 4000 });
      else setTimeout(prepare, 1500);
    }
  }
  // Fly mode moves the eye on real time (it carries on when the town's clock is held).
  ui?.fly.frame(real);
  // Flames turn to whichever eye draws: fly mode's while flying (its pitch is above the horizon, the
  // orbit camera's below it).
  const eye = view.getEyeCamera();
  const orbit = view.getCamera();
  mischief.camera = eye ? { yaw: eye.yaw, pitch: -eye.pitch } : { yaw: orbit.yaw, pitch: orbit.pitch };
  // A frame that dressed the town makes no mischief edit (the two heavy jobs do not share a frame).
  mischief.holdEdits = ready !== null;
  life.update(dt);
  mischief.flush();
  mischief.holdEdits = false;
  ui?.beforeRender();
  render();
  spreadWork = view.spreadMs?.() ?? 0;
  // The loading drawing goes when the dressed town is on screen (on Windows the view may still be waiting for its shaders).
  if (ready) loaderDue = true;
  if (loaderDue && view.started?.() !== false) {
    loaderDue = false;
    dismissLoader();
  }
  ui?.frame();
  // L57, L63: a note when a wedding, a beach day or another scene is on (one at a time, now and then).
  if (ui) (note ??= sceneNote(ui)).update(view.stage);
  // The strip at the top right: how many live here.
  if (ui && statsOn) {
    const v = statsWatch.update(performance.now());
    if (v) (statsStrip ??= createStatsStrip(ui.el)).show(v);
  }
  const postActive =
    (viewExt.isCameraMoving?.() ?? false) ||
    (ui?.fly.moving ?? false) ||
    (ui?.growth.active ?? false) ||
    (ui?.pendingVisual ?? false) ||
    mischief.busy ||
    loaderDue ||
    (view.pending?.() ?? 0) > 0;
  const postOccluded = (ui?.occluded ?? false) && !postActive;
  const nextState = postOccluded ? 'sleep' : pacer.loopState(now, postActive);
  if (nextState === 'sleep') {
    suspendSleepAudio(now);
  } else {
    resumeSleepAudio(now);
  }
  prevLoopState = nextState;
  return { state: nextState, intervalMs: nextState === 'sleep' ? 0 : pacer.targetIntervalMs(now, postActive) };
}
if (document.visibilityState !== 'hidden') startLoop();
else loopScheduler.setHidden(true);

declare global {
  interface Window {
    __lc?: unknown;
  }
}
window.__lc = {
  view,
  get signals() {
    return signals;
  },
  /** Applies an edit if it is legal; returns whether it was. */
  edit: (e: Edit): boolean => game.edit(e).ok,
  world: (): World => game.world,
  terrain: (): Terrain => game.terrain,
  shape: (): ShapePlan => game.shape,
  game,
  ui,
  autosave,
  keeper,
  mischief,
  /** The raid (src/life/raid): `raids.summon({ at, kind })`, `raids.current`. */
  raids: raidsOf(view.stage),
  music,
  /** How sharp the page is drawn: the level in use and the levels (src/render/quality.ts). */
  quality: () => view.quality?.() ?? null,
  /** Active thermal/power tier (`eco` | `balanced` | `ultra`) and runtime switcher (src/render/power.ts). */
  power: () => powerMode,
  setPower: setPowerMode,
  /** Current foreground loop state (`active` | `idle` | `sleep` | `hidden`). */
  loopState: () => loopScheduler.state,
};
