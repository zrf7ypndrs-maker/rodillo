// @ts-check
// A ride in progress: drives the trainer (ERG or simulated slope with virtual
// gears), tracks intervals, and records 1 Hz samples.

import { VirtualBike, DevEstimator, G } from './physics.js';
import { flatten, retime, segTarget, fillMessage } from './workout.js';
import { Gearbox, DEFAULT_DRIVETRAIN, resolveDrivetrain, rideWheel } from './drivetrain.js';
import { Emitter } from '../ble/base.js';
import { ZP_WHEEL } from '../ble/zwifthub.js';

export const POWER_SHOW_S = 5; // power box smoothing, seconds
const POWER_BUF_S = 10;
const AIM_AVG_S = 5;     // slope power target: judged on the same 5 s average the power box shows
const AIM_SETTLE_S = 10; // time to find the gear at the start of a slope step before the power card says anything

export const DEFAULT_SETTINGS = {
  ftp: 150,             // neutral start for a new rider (first-run asks; a ramp test finds it)
  riderKg: 75,
  bikeKg: 9,
  bikeSpec: null,        // { type, material, front, rear, build } (engine/bikes.js) when bikeKg is estimated; null = typed
  cda: 0.32,
  crr: 0.004,
  wheelCirc: 2.105,       // the bike's wheel (m), set by the bike in use (engine/garage.js); Zwift 24 ignores it
  realDev: 5.1,          // metres per crank rev the trainer sees (learned)
  trainerMassKg: 75,     // mass the trainer assumes in sim mode (feedforward)
  maxSendGrade: 0.25,    // grade range sent to the trainer; Settings > Trainer sets it from the model's spec
  minSendGrade: -0.15,
  trainerModel: '',      // key in engine/trainers.js, 'custom', or '' = not chosen yet (picked from the name on first connect)
  gradeScale: 1.0,       // 1.0 = full realism (Zwift default is 0.5)
  drivetrain: DEFAULT_DRIVETRAIN, // preset id in engine/drivetrain.js, or 'custom'
  customDrivetrain: null,         // { rings, cogs, wheel } when drivetrain is 'custom' (its wheel is not used)
  shiftStyle: 'sram',     // 'sram' | 'shimano' (2x), 'right' | 'left' (1x: the shifter's side)
  gearings: null,         // the rider's own gearings (engine/garage.js); built-ins aren't stored
  ergCadenceGuard: true,
  autoPauseSec: 5,       // pause after this long with no pedalling (ERG) or no speed (slope); 0 = off
  painVision: 'full',    // 'off' | 'subtle' | 'full': edges blur near the end of hard reps (js/pain.js)
  riderName: '',         // the coach uses it in messages ({name})
  trainerShifting: 'auto', // 'auto' = in the trainer when it speaks the Zwift protocol, else in Rodillo; 'app' = always Rodillo
  garage: null,          // saved bikes (engine/garage.js); null = none yet (a new rider's empty garage)
  bike: '',              // id of the garage bike in use ('' = none: weight and wheel as set)
  climbDetail: {},       // real climbs: detail level per workout id (js/engine/climb.js), only when not the climb's default
  titleMusic: 'normal',  // 'normal' | 'soft' | 'off': the home screens' music loop (js/music.js)
  countdownSound: 'on',  // 'on' | 'soft' | 'off': the last 3 s of a step and the next one's start (js/countdown.js)
  taps: 'all',           // 'all' | 'sound' | 'haptic' | 'off': tap sounds and phone haptics on the home screens (js/sound.js)
  setup: '',             // 'done' once first-run setup is finished (js/setup.js; synced, so every device skips it)
};

// The trim carried from one ride to the next stays small: it only has to cancel the trainer's own drag. A large
// value is a wound-up correction from a ride that sat at the trainer's limit, not something to start with.
const TRIM_CARRY = 0.06;
// Time constant of the trim (s). It only has to follow slow things (the trainer's drag, a mass mismatch). At 4 s it
// rang against the KICKR CORE's few seconds of brake ramp + power reporting lag: 180-270 W swings at a steady 20%
// and 55 rpm (Nov 11, Agustín; reproduced in test with a 4 s lag). 20 s stays steady past 8 s of lag.
const TRIM_TAU = 20;
const clampTrim = (t) => Math.max(-TRIM_CARRY, Math.min(TRIM_CARRY, Number(t) || 0));

export class Session extends Emitter {
  /**
   * @param {object} o
   * @param {any} o.trainer Trainer (js/ble/trainer.js) or the demo sim.
   * @param {any} [o.hr] Heart rate strap, if any.
   * @param {import('../types.js').Settings} o.settings
   * @param {import('../types.js').Workout | null} [o.workout] Null = free ride.
   * @param {string} [o.name]
   */
  constructor({ trainer, hr, settings, workout = null, name }) {
    super();
    this.trainer = trainer;
    this.hr = hr;
    this.s = { ...DEFAULT_SETTINGS, ...settings };
    this.gb = new Gearbox(resolveDrivetrain(this.s));
    this.bikeWheel = this.s.wheelCirc; // the bike's; this.s.wheelCirc is what the ride uses (Zwift 24: road)
    this.s.wheelCirc = rideWheel(this.gb.d, this.bikeWheel);
    this.workout = workout;
    this.segs = workout ? flatten(workout, this.s.ftp) : null;
    this.name = name || workout?.name || 'Free ride';
    this.bike = new VirtualBike(this.s);
    this.devEst = new DevEstimator(this.s.realDev);
    this.gOff = clampTrim(this.s.gradeTrim); // closed-loop grade correction (learned per ride)
    this.cadHist = [];

    this.intensity = 1.0;
    this.gradeOffset = 0;      // manual grade in free ride (fraction)
    this.ergOff = false;       // rider turned ERG off: ERG intervals ride as slope until the rider turns it back on (never automatic)
    this.paused = true;
    this.started = false;
    this.finished = false;
    this.elapsed = 0;          // active seconds
    this.segI = 0;             // current segment
    this.segT0 = 0;            // elapsed time when it started
    this.segD0 = 0;            // distance when it started
    this.segAgg = [];          // running per-segment stats
    this.grade = 0;            // smoothed virtual grade being ridden
    this.climbed = 0;          // metres climbed in slope mode
    this.altitude = 100;
    this.samples = [];
    this.laps = [];
    this.lapStart = 0;
    this.powerBuf = [];
    this.lastSentGrade = 0;
    this.maxed = false;
    this.mode = this.segs?.[0]?.kind === 'erg' ? 'erg' : 'sim'; // known before the ride starts so the layout is right
    this.target = null;
    this._sampleAcc = 0;
    this._lowCad = 0;
    this._guard = false;
    /** @type {number | undefined} epoch ms of the first start, set by start() */
    this.startMs = undefined;
    /** @type {Set<string> | undefined} timed messages already shown ("segI:k"), made by _messages() */
    this._msgDone = undefined;
  }

  // ---------- controls ----------
  start() { this.started = true; this.paused = false; this.autoPaused = false; this.startMs ||= Date.now(); this.emit('change'); }
  togglePause() { if (!this.started) return this.start(); this.paused = !this.paused; this.autoPaused = false; this.emit('change'); }
  /** Rear shift, dir +1 = harder. */
  shift(dir) { if (this.gb.shiftRear(dir)) { this.emit('shift', this.gb.label); this.emit('change'); } }
  shiftFront(dir) { if (this.gb.shiftFront(dir)) { this.emit('shift', this.gb.label); this.emit('change'); } }
  toggleFront() { if (this.gb.toggleFront()) { this.emit('shift', this.gb.label); this.emit('change'); } }
  bump(dir) {
    if (this.mode === 'erg') this.intensity = Math.max(0.5, Math.min(1.5, Math.round((this.intensity + 0.01 * dir) * 100) / 100));
    else this.gradeOffset = Math.max(-0.1, Math.min(0.2, Math.round((this.gradeOffset + 0.01 * dir) * 100) / 100));
    this.emit('change');
  }
  toggleErg() { this.ergOff = !this.ergOff; this.emit('change'); }
  /** Settings changed mid-ride (pause screen > Settings / Garage): weights, gearing and trainer limits apply at
   *  once (gearing can change mid-ride). A new drivetrain starts in the gear closest to the current development. FTP and the learned grade trim /
   *  development stay as the ride started (the workout's watts were set from that FTP). */
  applySettings(next) {
    const keep = { ftp: this.s.ftp, gradeTrim: this.s.gradeTrim, realDev: this.s.realDev };
    const before = JSON.stringify(resolveDrivetrain(this.s)), dev = this.gb.ratio * this.s.wheelCirc;
    Object.assign(this.s, next, keep);
    this.bikeWheel = next.wheelCirc ?? this.bikeWheel;
    if (JSON.stringify(resolveDrivetrain(this.s)) !== before) {
      // land on the gear with the closest development (ratio x wheel), so the pedals feel about the same
      const gb = new Gearbox(resolveDrivetrain(this.s));
      const ratio = dev / rideWheel(gb.d, this.bikeWheel);
      let best = null;
      for (let f = 0; f < (gb.isDouble ? gb.d.rings.length : 1); f++) {
        if (gb.isDouble) gb.front = f;
        gb.setClosest(ratio);
        const d = Math.abs(gb.ratio - ratio);
        if (!best || d < best.d) best = { d, f: gb.front, r: gb.rear };
      }
      gb.front = best.f; gb.rear = best.r;
      this.gb = gb;
    }
    this.s.wheelCirc = rideWheel(this.gb.d, this.bikeWheel);
    this.emit('change');
  }
  skip() {
    if (!this.seg) return;
    this._extendTest();
    this._advance();
    this.emit('change');
  }
  /** Manual lap (free ride, or after a workout ends). In a workout every interval is its own lap. */
  lap() {
    this._closeLap();
    this.emit('lap');
  }
  _closeLap() {
    const n = this.samples.length;
    if (n - 1 > this.lapStart) { this.laps.push({ startIdx: this.lapStart, endIdx: n - 1 }); this.lapStart = n; }
  }
  finish() {
    this.finished = true; this.paused = true;
    if (this.samples.length - 1 > this.lapStart) this.laps.push({ startIdx: this.lapStart, endIdx: this.samples.length - 1 });
    this.trainer.setErg?.(0);
    this.emit('finish');
  }

  // ---------- open-ended tests (steps with untilFail) ----------
  get inTest() { return !!this.seg?.untilFail; }
  /** Ends the test now: the current step is cut where it is, the test steps not ridden are dropped,
   *  and the ride moves on to what follows them (the cool-down). Returns false outside a test. */
  endTest(reason = 'manual') {
    const g = this.seg;
    if (!g?.untilFail) return false;
    const i = this.segI;
    let j = i + 1;
    while (j < this.segs.length && this.segs[j].untilFail) j++;
    const step = this.segs.slice(0, i + 1).filter((x) => x.untilFail).length;
    g.dur = Math.max(1, Math.round(this.segElapsed));
    g.msgs = g.msgs.filter((m) => m.t < g.dur);
    this.segs.splice(i + 1, j - i - 1);
    retime(this.segs);
    this.segsChanged = true;
    this._failFor = 0; this._stopFor = 0;
    this._noPauseFor = 30;
    this._advance();
    this.emit('testEnd', { reason, step, label: g.label, target: Math.round(g.to * this.s.ftp * this.intensity) });
    this.emit('change');
    return true;
  }
  /** Last test step done and the rider is still holding it: add the next one at the same increment. */
  _extendTest() {
    const i = this.segI, g = this.segs[i];
    if (!g?.untilFail || this.segs[i + 1]?.untilFail) return;
    const prev = this.segs[i - 1];
    const inc = prev?.untilFail && prev.kind === 'erg' ? g.from - prev.from : 0.06;
    const n = this.segs.slice(0, i + 1).filter((x) => x.untilFail).length + 1;
    const next = {
      ...g, label: /^Step \d+$/.test(g.label) ? `Step ${n}` : g.label, rep: null, msgs: [],
      from: Math.round((g.from + inc) * 1000) / 1000, to: Math.round((g.to + inc) * 1000) / 1000,
    };
    if (g.watts != null) next.watts = g.watts + (prev?.untilFail && prev.watts != null ? g.watts - prev.watts : 20);
    this.segs.splice(i + 1, 0, next);
    retime(this.segs);
    this.segsChanged = true;
  }
  /** The test ends on its own when the rider can't hold the target: 3 s power under 85% of it
   *  (or the ERG cadence guard kicked in) for 8 s in a row. */
  _watchTest(dt, ergTarget, power, cadence) {
    if (!this.seg?.untilFail || ergTarget == null) { this._testHard = false; return; }
    // stopped pedalling from 70% FTP up: that's the end, well before auto-pause would kick in.
    // Easier steps: a stop is a break (water, a fan), so auto-pause handles it as usual.
    this._testHard = ergTarget >= 0.7 * this.s.ftp;
    const stopped = this._testHard && cadence < 30 && power < 0.3 * ergTarget;
    this._stopFor = stopped ? (this._stopFor || 0) + dt : 0;
    if (this._stopFor >= 2) { this.endTest('stopped'); return; }
    if (this.segElapsed < 2) return;
    const low = this._guard || this.power3s < 0.85 * ergTarget;
    this._failFor = low ? (this._failFor || 0) + dt : 0;
    if (this._failFor >= 8) this.endTest('fail');
  }

  // ---------- derived ----------
  get workoutTime() { return this.elapsed; }
  get segIndex() { return this.segs && this.segI < this.segs.length ? this.segI : -1; }
  get seg() { const i = this.segIndex; return i >= 0 ? this.segs[i] : null; }
  get segElapsed() { return this.elapsed - this.segT0; }
  get segDist() { return this.bike.dist - this.segD0; }
  /** 0..1 through the current segment, by distance for distance steps, else by time. */
  get segProgress() { const g = this.seg; if (!g) return 1; return g.dist ? this.segDist / g.dist : this.segElapsed / g.dur; }
  /** Remaining in the current segment: { sec } or { m }. */
  get segRemaining() { const g = this.seg; if (!g) return null; return g.dist ? { m: Math.max(0, g.dist - this.segDist) } : { sec: Math.max(0, g.dur - this.segElapsed) }; }
  /** Position on the workout chart's time axis (uses estimated durations for distance steps). */
  get chartPos() {
    const g = this.seg;
    if (g) return g.start + Math.min(1, this.segProgress) * g.dur;
    const last = this.segs?.at(-1);
    return last ? last.end + (this.elapsed - this.segT0) : this.elapsed;
  }
  _advance() {
    this._closeLap(); // auto lap per interval (skips included) in the exported FIT
    this.segI++; this.segT0 = this.elapsed; this.segD0 = this.bike.dist; this.emit('segment', this.segI);
  }
  /** Cadence vs the current segment's target: null (no target / settling), 'ok', 'low' or 'high'. */
  get cadStatus() {
    const g = this.seg;
    if (!g?.cad || this.paused || !this.started || this.segElapsed < 8 || !this.cadBuf?.length) return null;
    const c = this.cadBuf.reduce((a, x) => a + x, 0) / this.cadBuf.length;
    return c < g.cad.lo ? 'low' : c > g.cad.hi ? 'high' : 'ok';
  }
  /** Power vs a slope step's aim (5 s average, after 10 s to settle): null (no aim / settling), 'ok', 'low' or 'high'. */
  get aimStatus() {
    const g = this.seg;
    if (!g?.aim || g.kind !== 'sim' || this.paused || !this.started || this.segElapsed < AIM_SETTLE_S || !this.powerBuf.length) return null;
    const p = this.powerAvg(AIM_AVG_S), ftp = this.s.ftp;
    return p < g.aim.lo * ftp ? 'low' : p > g.aim.hi * ftp ? 'high' : 'ok';
  }
  /** Trailing average of the last `sec` seconds of trainer power (buffer holds POWER_BUF_S). */
  powerAvg(sec) {
    const b = this.powerBuf, n = Math.min(b.length, Math.max(1, Math.round(sec / (this._dt || 0.25))));
    if (!n || !b.length) return 0;
    let t = 0; for (let i = b.length - n; i < b.length; i++) t += b[i];
    return t / n;
  }
  get power3s() { return this.powerAvg(3); }
  /** What the power box shows: POWER_SHOW_S average (3 s felt spiky, Nov 11). */
  get powerShown() { return this.powerAvg(POWER_SHOW_S); }
  get ratio() { return this.gb.ratio; }

  /** Called ~4x per second with dt seconds. One engine tick, in order: read the sensors, auto start / pause /
   *  resume, then (riding only) the segment and its target, the trainer (ERG, slope in the trainer, or slope with
   *  the trim), height, timed messages and the 1 Hz sample. */
  tick(dt) {
    const { power, cadence, trainerV, hr } = this._sensors(dt);
    this._autoPause(dt, power, cadence);
    if (this.paused || this.finished) {
      this.emit('tick');
      return;
    }
    this.elapsed += dt;
    this._nextSegment();
    const ergTarget = this._targets(dt);
    if (ergTarget !== null) this._ergStep(dt, ergTarget, power, cadence, trainerV);
    else if (this.s.trainerShifting !== 'app' && this.trainer.zwiftShifting) this._zwiftStep(dt, power, cadence);
    else this._slopeStep(dt, power, cadence, trainerV);
    this._height(dt);
    this._messages();
    this._record(dt, power, cadence, hr);
    this.emit('tick');
  }

  /** This tick's readings (trainer, HR strap); keeps the power and cadence buffers and learns the real gear. */
  _sensors(dt) {
    const td = this.trainer.data || {};
    const power = Math.max(0, td.power || 0);
    const cadence = td.cadence || 0;
    const trainerV = (td.speedKmh || 0) / 3.6;
    const hr = (this.hr && this.hr.bpm) || td.hr || 0;

    // Shifting in the trainer (Zwift protocol): the trainer may report virtual speed, so don't learn the real gear from it.
    const zp = this.mode === 'sim' && this.s.trainerShifting !== 'app' && !!this.trainer.zwiftShifting;
    if (!zp) this.devEst.update(trainerV, cadence);
    this.powerBuf.push(power);
    this.cadBuf = this.cadBuf || [];
    this.cadBuf.push(cadence);
    while (this.cadBuf.length > Math.round(3 / dt)) this.cadBuf.shift();
    this._dt = dt;
    while (this.powerBuf.length > Math.round(POWER_BUF_S / dt)) this.powerBuf.shift();
    return { power, cadence, trainerV, hr };
  }

  /** Auto start on the first second of pedalling, auto resume after an auto pause, auto pause when idle. */
  _autoPause(dt, power, cadence) {
    if (this._noPauseFor > 0) this._noPauseFor -= dt;
    if (this.finished) return;
    const pedalling = cadence > 15 || power > 15;
    this._activeFor = pedalling ? (this._activeFor || 0) + dt : 0;
    if (!this.started && this._activeFor >= 1) { this.start(); this.emit('autostart'); }
    else if (this.paused && this.autoPaused && this._activeFor >= 1) { this.paused = false; this.autoPaused = false; this.emit('autoresume'); }
    else if (!this.paused && this.s.autoPauseSec > 0) {
      const idle = this.mode === 'erg' ? power < 5 && cadence < 5 : this.bike.v < 0.3 && cadence < 5;
      // no auto-pause in the hard part of a test or for 30 s after it ends (the rider is spent; the result is on screen)
      const hold = (this.inTest && this._testHard) || this._noPauseFor > 0;
      this._idleFor = idle && !hold ? (this._idleFor || 0) + dt : 0;
      if (this._idleFor >= this.s.autoPauseSec) {
        this.paused = true; this.autoPaused = true; this._idleFor = 0;
        this.emit('autopause');
      }
    }
  }

  /** Moves past every segment already done (an open-ended test's last step adds the next one first). */
  _nextSegment() {
    while (this.seg && this.segProgress >= 1) { this._extendTest(); this._advance(); }
  }

  /** What the current segment asks for: sets planTarget, moves the ridden grade toward the target grade (at most
   *  1 %/s, so the trainer doesn't lurch) and returns the ERG watts, or null when riding a slope. */
  _targets(dt) {
    const seg = this.seg;
    let targetGrade = this.gradeOffset;
    let ergTarget = null;
    this.planTarget = null; // the workout's own watts (effort 100%): reps are scored against this
    if (seg) {
      if (seg.kind === 'erg' && !this.ergOff) {
        this.planTarget = segTarget(seg, this.segProgress) * this.s.ftp;
        ergTarget = this.planTarget * this.intensity;
      }
      else if (seg.kind === 'sim') targetGrade = (seg.free ? 0 : seg.grade) + this.gradeOffset;
    } else if (this.segs && !this.workoutDone) {
      this.workoutDone = true;
      this.emit('workoutDone');
    }
    targetGrade *= targetGrade > 0 ? this.s.gradeScale : 1;

    const maxStep = 0.01 * dt;
    this.grade += Math.max(-maxStep, Math.min(maxStep, targetGrade - this.grade));
    return ergTarget;
  }

  /** ERG: the target watts to the trainer (60% while the cadence guard holds), test watch, speed and distance. */
  _ergStep(dt, ergTarget, power, cadence, trainerV) {
    this.mode = 'erg';
    // spiral-of-death guard: ease off if cadence collapses
    if (this.s.ergCadenceGuard) {
      if (cadence < 40 && power > 0) this._lowCad += dt; else if (cadence > 60) { this._lowCad = 0; this._guard = false; }
      if (this._lowCad > 3) this._guard = true;
    }
    this.target = Math.round(this._guard ? ergTarget * 0.6 : ergTarget);
    this.trainer.setErg(this.target);
    this._watchTest(dt, ergTarget, power, cadence);
    // speed and distance: the trainer's own speed (matches the FR970 with the KICKR paired);
    // physics only when the trainer reports none (dropout, or coasting to a stop)
    if (trainerV > 0.3) this.bike.stepTrainer(dt, trainerV);
    else this.bike.stepPower(dt, power, 0);
    this.maxed = false;
  }

  /** Slope with shifting in the trainer (Zwift protocol, Nov 11): send the road grade and the virtual gear; the
   *  trainer measures its real gear and sets the brake itself, many times a second. No feedforward, no trim,
   *  nothing to wind up. The ratio is scaled to the wheel the trainer assumes (700c) so its virtual speed matches
   *  this bike's. */
  _zwiftStep(dt, power, cadence) {
    this.mode = 'sim';
    this.target = null;
    this.bike.stepSim(dt, power, cadence, this.grade, this.ratio);
    this.zwiftShifting = true;
    this.maxed = false;
    this.lastSentGrade = this.grade;
    this.trainer.setZwiftSim({
      grade: this.grade,
      gearRatio: this.ratio * (this.s.wheelCirc / ZP_WHEEL),
      riderKg: this.s.riderKg, bikeKg: this.s.bikeKg,
    });
  }

  /** Slope with shifting in Rodillo (FTMS): the grade that gives the virtual bike's force at the trainer's speed
   *  (feedforward) plus the slow trim, clamped to the trainer's range. Freewheeling: the trainer's minimum. */
  _slopeStep(dt, power, cadence, trainerV) {
    this.mode = 'sim';
    this.target = null;
    this.zwiftShifting = false;
    const res = this.bike.stepSim(dt, power, cadence, this.grade, this.ratio);
    const k = this.bike.dev(this.ratio) / this.devEst.dev;
    let gs = this.s.minSendGrade;
    if (res.engaged) {
      // feedforward: the grade that makes trainer force x its speed = road force x virtual speed
      const ff = (k * res.force) / (this.s.trainerMassKg * G);
      this._trim(dt, ff, res.force * res.v, power, cadence, Math.max(trainerV, 2));
      gs = ff + this.gOff;
    } else this.cadHist = [];
    this.maxed = gs > this.s.maxSendGrade;
    gs = Math.max(this.s.minSendGrade, Math.min(this.s.maxSendGrade, gs));
    this.lastSentGrade = gs;
    this.trainer.setGrade(gs);
  }

  /** Feedback: slowly trim the grade until measured power matches the virtual demand (W). This cancels whatever
   *  the trainer adds on its own (built-in drag, different mass). Only at a steady cadence; never past the
   *  trainer's range (`vr`: the trainer's speed, at least 2 m/s). */
  _trim(dt, ff, demand, power, cadence, vr) {
    this.cadHist.push(cadence);
    if (this.cadHist.length > 8) this.cadHist.shift();
    const cadSteady = this.cadHist.length === 8 && Math.max(...this.cadHist) - Math.min(...this.cadHist) < 6;
    if (!(cadSteady && power > 15 && cadence > 30)) return;
    const err = demand - power;
    // Anti-windup (Nov 11, Agustín's 20% test): at the trainer's ceiling more grade can't add power, and at
    // its floor less grade can't take any away. Trimming further that way only winds the correction up; it
    // then stayed stuck after he shifted from 32x14 to 32x52, so the trainer stayed maxed in the easiest gear.
    const raw = ff + this.gOff;
    const stuck = (raw >= this.s.maxSendGrade && err > 0) || (raw <= this.s.minSendGrade && err < 0);
    if (stuck) return;
    this.gOff += (err / (this.s.trainerMassKg * G * vr)) * (dt / TRIM_TAU);
    this.gOff = Math.max(-0.12, Math.min(0.12, this.gOff));
  }

  /** Height from the ridden grade; "Climbed" counts slope riding only (ride screen tile, UX roadmap item 7). */
  _height(dt) {
    const dh = this.bike.v * dt * Math.sin(Math.atan(this.grade));
    this.altitude += dh;
    if (this.mode === 'sim' && dh > 0) this.climbed += dh;
  }

  /** One sample a second of active riding (the FIT file, the ride chart and the per-interval stats). */
  _record(dt, power, cadence, hr) {
    this._sampleAcc += dt;
    if (this._sampleAcc < 1) return;
    this._sampleAcc -= 1;
    this.samples.push({
      t: Date.now(), power: Math.round(power), hr: hr ? Math.round(hr) : undefined, cadence: Math.round(cadence),
      speed: this.bike.v, distance: this.bike.dist, altitude: this.altitude,
      grade: this.mode === 'sim' ? this.grade * 100 : 0, target: this.target, gear: Math.round(this.ratio * 100) / 100,
      // planned watts (effort 100%) and the effort multiplier when it isn't 1 (Nov 12: reps are scored against the plan)
      plan: this.mode === 'erg' && this.planTarget != null ? Math.round(this.planTarget) : undefined,
      eff: this.mode === 'erg' && this.planTarget != null && this.intensity !== 1 ? this.intensity : undefined,
      // slope diagnostics (Nov 11): grade actually sent to the trainer and the closed-loop trim, both in %
      sent: this.mode === 'sim' ? Math.round((this.lastSentGrade ?? 0) * 1000) / 10 : undefined,
      trim: this.mode === 'sim' && !this.zwiftShifting ? Math.round(this.gOff * 1000) / 10 : undefined,
      zp: this.mode === 'sim' && this.zwiftShifting ? 1 : undefined, // shifting done by the trainer (Zwift protocol)
      wt: this.workoutTime, wx: this.chartPos, si: this.segIndex, st: Math.round(this.segElapsed),
    });
    this._aggregate(this.samples.at(-1));
  }

  /** Emits 'message' (text) for each timed message the rider just reached. Skipped steps stay silent. */
  _messages() {
    const g = this.seg;
    if (!g?.msgs?.length) return;
    const done = (this._msgDone ||= new Set());
    const pos = Math.min(1, this.segProgress) * g.dur;
    g.msgs.forEach((m, k) => {
      const key = `${this.segI}:${k}`;
      if (done.has(key) || pos < m.t) return;
      done.add(key);
      if (pos - m.t <= 15) this.emit('message', fillMessage(m.text, { seg: g, watts: this.target ?? (g.kind === 'erg' ? segTarget(g, this.segProgress) * this.s.ftp * this.intensity : g.aim ? g.aim.mid * this.s.ftp : null), ftp: this.s.ftp, name: this.s.riderName }));
    });
  }

  _aggregate(x) {
    if (x.si < 0) return;
    const a = (this.segAgg[x.si] ||= { n: 0, p: 0, hr: 0, hrN: 0, cad: 0 });
    a.n++; a.p += x.power; a.cad += x.cadence;
    if (x.hr) { a.hr += x.hr; a.hrN++; }
  }

  /** Learned calibration values to persist into settings after a ride. */
  learned() { return { realDev: this.devEst.dev, gradeTrim: Math.round(clampTrim(this.gOff) * 1000) / 1000 }; }
}

export { G };
