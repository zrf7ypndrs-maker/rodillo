// @ts-check
// First-run setup for a new rider (launch session 5): one question per screen (name, FTP or "start with a ramp test",
// weight, bike from the weight presets, gearing, a trainer check), then Today. Shown once per rider: the answers and
// the flag (settings.setup = 'done') go through saveSettings() and the settings sync into the plan, so every device
// of that rider skips it. A new plan is created with plan.setup = 'new' (starterPlan in js/app.js).
// First half, pure (tested in test/setup.mjs): who needs it, the steps, the choices, the settings it writes.
// Second half, the DOM (#setup, checked by the smoke test on desktop and the phone): initSetup(deps), openSetup(),
// setupOpen(), setupAction() for the Zwift Ride and the keyboard (js/controls.js 'setup' screen).
// Launch session 6: the same panel asks the starter block's questions (openStarter(): which block, which days, the
// longest weekday ride, when to start), then deps.startBlock() writes it (js/starter.js builds it). Same look, same
// ring and controller handling; Back on its first step (or B / Esc) closes it.
// Never import app.js from here.
import { BIKE_PRESETS, presetSpec, estimateBikeKg, BIKE_TYPES } from './engine/bikes.js';
import { DRIVETRAINS } from './engine/drivetrain.js';
import { selectPreset, gearingLine } from './engine/garage.js';
import { DEFAULT_SETTINGS } from './engine/session.js';
import { BLOCKS, CAPS, WEEKDAYS, MIN_DAYS, startDay } from './starter.js';
import { dkey, dayDate } from './dates.js';
import { $, $$, esc } from './ui.js';

/** @typedef {import('./types.js').Settings} Settings */
/** @typedef {import('./types.js').Plan} Plan */
/** @typedef {import('./types.js').SetupDeps} Deps */
/**
 * @typedef {object} SetupAnswers What the rider picked so far.
 * @property {string} name
 * @property {number} ftp
 * @property {boolean} rampTest  "I don't know it": the default FTP and a ramp test today
 * @property {number} kg
 * @property {string} bike       a BIKE_PRESETS id
 * @property {string} drivetrain a DRIVETRAINS id
 */

export const SETUP_STEPS = ['name', 'ftp', 'weight', 'bike', 'gearing', 'trainer'];
export const FTP_RANGE = { min: 50, max: 600, step: 5 };
export const KG_RANGE = { min: 30, max: 200, step: 0.5 };
export const RAMP_TEST = 'ramp-test';

/**
 * Whether this rider still needs first-run setup: their plan was made new (plan.setup 'new') and they haven't
 * finished it on any device (settings.setup 'done', synced). A plan from before launch session 5 counts as new only
 * while it is the untouched starter plan (no days, no settings, no coach), so an existing rider never sees it.
 * @param {Plan | null | undefined} plan @param {Partial<Settings>} settings
 */
export function needsSetup(plan, settings) {
  if (!plan || settings?.setup === 'done' || plan.settings?.setup === 'done') return false;
  if (/** @type {any} */ (plan).setup === 'new') return true;
  if ('setup' in plan) return false;
  const empty = (o) => !o || !Object.keys(o).length;
  return plan.name === 'My plan' && empty(plan.days) && empty(plan.settings) && empty(plan.daily) && !plan.ftpSetAt;
}

/** A number kept in its range, on its step (the − / + buttons). @param {number} x @param {{ min: number, max: number, step: number }} r */
export function clampTo(x, r) {
  const n = Number(x);
  if (!Number.isFinite(n)) return null;
  const v = Math.round(n / r.step) * r.step;
  return Math.round(Math.min(r.max, Math.max(r.min, v)) * 10) / 10;
}
/** A typed number that fits the range (any value, not only the buttons' steps). @param {unknown} x @param {{ min: number, max: number }} r */
export const inRange = (x, r) => typeof x === 'number' && Number.isFinite(x) && x >= r.min && x <= r.max;

/** The bike presets as groups: [{ group, items: [{ id, name, kg }] }]. */
export function bikeChoices() {
  const groups = [];
  for (const [id, p] of Object.entries(BIKE_PRESETS)) {
    let g = groups.find((x) => x.group === p.group);
    if (!g) groups.push(g = { group: p.group, items: [] });
    g.items.push({ id, name: p.name, kg: estimateBikeKg(presetSpec(id)) });
  }
  return groups;
}

/** The wheel a bike type rolls on (m): road 700 x 25c, gravel and cyclocross 700 x 40c, hybrid 700 x 32c, MTB 29 x 2.4. */
export function wheelForType(type) {
  if (BIKE_TYPES[type]?.fam === 'mtb') return 2.32;
  if (type === 'gravel' || type === 'cx') return 2.2;
  if (type === 'hybrid') return 2.155;
  return 2.105;
}

/** The garage bike a preset makes (mid-range build, estimated weight), or null. @param {string} id */
export function bikeFromPreset(id) {
  const spec = presetSpec(id);
  if (!spec) return null;
  return { id: 'bike', name: BIKE_PRESETS[id].name, bikeKg: estimateBikeKg(spec), bikeSpec: spec, wheel: wheelForType(spec.type) };
}

/** The gearing groups that fit a bike preset: Zwift virtual first (easy when unsure), then the bike's family. */
export function gearingChoices(bikeId) {
  const type = BIKE_PRESETS[bikeId]?.type || 'road';
  const fam = BIKE_TYPES[type]?.fam || 'road';
  const fits = (g) => fam === 'mtb' ? g === 'Mountain bike'
    : type === 'gravel' || type === 'cx' ? g === 'Gravel' || g.startsWith('Road')
    : g.startsWith('Road') || (type === 'hybrid' && g === 'Gravel');
  const groups = [{ group: 'Not sure', items: [{ id: 'zwift-24', name: 'Zwift virtual, 24 gears', line: 'Works with any bike' }] }];
  for (const [id, d] of Object.entries(DRIVETRAINS)) {
    if (d.seq || !fits(d.group)) continue;
    let g = groups.find((x) => x.group === d.group);
    if (!g) groups.push(g = { group: d.group, items: [] });
    g.items.push({ id, name: d.name, line: gearingLine({ drivetrain: id, customDrivetrain: null }) });
  }
  return groups;
}

/** The first answers: the rider's current settings (name, FTP, weight), nothing picked yet. @param {Partial<Settings>} st */
export function startAnswers(st = {}) {
  return { name: st.riderName || '', ftp: st.ftp ?? DEFAULT_SETTINGS.ftp, rampTest: false, kg: st.riderKg ?? DEFAULT_SETTINGS.riderKg, bike: '', drivetrain: '' };
}

/** Whether a step's answer lets the rider go on. @param {string} step @param {SetupAnswers} a */
export function stepDone(step, a) {
  if (step === 'ftp') return a.rampTest || inRange(a.ftp, FTP_RANGE);
  if (step === 'weight') return inRange(a.kg, KG_RANGE);
  if (step === 'bike') return !!BIKE_PRESETS[a.bike];
  if (step === 'gearing') return !!DRIVETRAINS[a.drivetrain];
  return true;
}

/**
 * The settings first-run writes: name, FTP (the default with a ramp test), weight, the bike as the garage's only one
 * and in use, the gearing and its shifting, and the done flag.
 * @param {SetupAnswers} a @param {Partial<Settings>} st
 * @returns {Partial<Settings>}
 */
export function setupSettings(a, st = {}) {
  const out = { riderName: a.name.trim().slice(0, 30), riderKg: inRange(a.kg, KG_RANGE) ? Math.round(a.kg * 10) / 10 : DEFAULT_SETTINGS.riderKg, setup: 'done' };
  out.ftp = a.rampTest || !inRange(a.ftp, FTP_RANGE) ? (st.ftp ?? DEFAULT_SETTINGS.ftp) : Math.round(a.ftp);
  const b = bikeFromPreset(a.bike);
  if (b) Object.assign(out, { garage: [b], bike: b.id, bikeKg: b.bikeKg, bikeSpec: b.bikeSpec, wheelCirc: b.wheel });
  Object.assign(out, selectPreset(st, a.drivetrain));
  return out;
}

/** "Step 2 of 6". @param {number} i @param {number} [n] */
export const stepLabel = (i, n = SETUP_STEPS.length) => `Step ${i + 1} of ${n}`;

// ------------------------------------------------------------------ starter blocks (launch session 6), pure
export const STARTER_STEPS = ['block', 'days', 'cap', 'start'];

/** @typedef {{ block: string, days: number[], cap: number, start: string }} StarterPick */

/**
 * The starter questions' first answers: nothing picked, or the days and cap of the rider's last block (the panel shows
 * again whenever the plan runs out). @param {Plan | null | undefined} plan @returns {StarterPick}
 */
export function startPick(plan) {
  const last = plan?.starter;
  const days = (last?.days || []).map((d) => WEEKDAYS.indexOf(d)).filter((i) => i >= 0);
  return { block: '', days, cap: CAPS.includes(last?.maxMinutes) ? last.maxMinutes : 0, start: '' };
}

/** Whether a starter step's answer lets the rider go on. @param {string} step @param {StarterPick} p */
export function starterStepDone(step, p) {
  if (step === 'block') return !!BLOCKS[p.block];
  if (step === 'days') return new Set(p.days).size >= MIN_DAYS;
  if (step === 'cap') return CAPS.includes(p.cap);
  return p.start === 'today' || p.start === 'monday';
}

/** Adds or takes away a weekday, kept in order. @param {number[]} days @param {number} d */
export const toggleDay = (days, d) => (days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort((a, b) => a - b));

/** The choices each starter step lists ([{ group, items }], like the bike list). @param {string} step @param {string} today a day key */
export function starterChoices(step, today) {
  const day = (k) => dayDate(k).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  if (step === 'block') return [{ group: '', items: Object.entries(BLOCKS).map(([id, b]) => ({ id, name: b.name, line: b.line })) }];
  if (step === 'cap') {
    const line = { 45: 'Steady Zone 2 rides: intervals need longer', 60: 'Intervals and Zone 2', 90: 'Adds sweet spot and longer Zone 2 rides' };
    return [{ group: '', items: CAPS.map((c) => ({ id: String(c), name: `${c} min`, line: line[c] })) }];
  }
  return [{ group: '', items: [
    { id: 'today', name: 'Today', line: day(startDay('today', today)) },
    { id: 'monday', name: 'Next Monday', line: day(startDay('monday', today)) },
  ] }];
}

// ------------------------------------------------------------------ the DOM part
/** @type {Deps['app']} */ let app;
/** @type {Deps['saveSettings']} */ let saveSettings;
/** @type {Deps['connect']} */ let connect;
/** @type {Deps['planToday']} */ let planToday;
/** @type {Deps['setTab']} */ let setTab;
/** @type {Deps['applyFocus']} */ let applyFocus;
/** @type {Deps['startBlock']} */ let startBlock;

let step = 0;
/** @type {SetupAnswers | null} */ let answers = null;
/** @type {StarterPick | null} */ let pick = null; // the starter questions (flow 'starter')
/** @type {'first-run' | 'starter'} */ let flow = 'first-run';
let busy = false;
let focus = 0;
const steps = () => (flow === 'starter' ? STARTER_STEPS : SETUP_STEPS);
const done = (s) => (flow === 'starter' ? starterStepDone(s, pick) : stepDone(s, answers));

/** @param {Deps} deps */
export function initSetup(deps) {
  ({ app, saveSettings, connect, planToday, setTab, applyFocus, startBlock } = deps);
  const root = $('#setup');
  root.addEventListener('click', (/** @type {MouseEvent} */ e) => {
    const t = /** @type {HTMLElement} */ (e.target).closest('button');
    if (t && root.contains(t) && t.id !== 'su-next') press(t); // Continue is the form's submit: handled there
  });
  root.addEventListener('submit', (e) => { e.preventDefault(); next(); });
  root.addEventListener('input', (/** @type {Event} */ e) => {
    if (flow !== 'first-run') return;
    const f = /** @type {HTMLInputElement} */ (e.target);
    if (f.id === 'su-name') answers.name = f.value;
    else if (f.id === 'su-ftp') { answers.ftp = Number(f.value); answers.rampTest = false; }
    else if (f.id === 'su-kg') answers.kg = Number(f.value);
    $('#su-next')?.toggleAttribute('disabled', !stepDone(SETUP_STEPS[step], answers));
  });
}

export const setupOpen = () => !!(answers || pick) && !$('#setup').classList.contains('hidden');

/** Opens first-run on its first step, from the rider's current settings. */
export function openSetup() {
  answers = startAnswers(app.settings);
  pick = null;
  flow = 'first-run';
  step = 0;
  $('#setup').classList.remove('hidden');
  document.documentElement.classList.add('setup-on');
  render();
}

/** Opens the starter block questions ("Pick a starter block" on Today's hero, js/today.js). */
export function openStarter() {
  if (setupOpen()) return;
  pick = startPick(app.coachPlan);
  answers = null;
  flow = 'starter';
  busy = false;
  step = 0;
  $('#setup').classList.remove('hidden');
  document.documentElement.classList.add('setup-on');
  render();
}

function closePanel() {
  answers = null;
  pick = null;
  $('#setup').classList.add('hidden');
  $('#setup').innerHTML = '';
  document.documentElement.classList.remove('setup-on');
}

/** Redraws the trainer step when a device connects or drops (app.js calls it from the device state hook). */
export function refreshSetup() { if (setupOpen() && flow === 'first-run' && SETUP_STEPS[step] === 'trainer') render(); }

const choiceList = (groups, on, tall = false) => groups.map((g) => `<div class="su-group">${g.group ? `<div class="su-gh">${esc(g.group)}</div>` : ''}${g.items.map((x) =>
  `<button type="button" class="su-choice${tall ? ' tall' : ''}${x.id === on ? ' on' : ''}" data-pick="${esc(x.id)}" aria-pressed="${x.id === on}"><span class="su-cn">${esc(x.name)}</span><span class="su-cl">${esc(x.line ?? `${x.kg} kg`)}</span></button>`).join('')}</div>`).join('');

/** The question, its help line and its controls for a starter step. */
function starterHtml(s) {
  const today = dkey(new Date());
  if (s === 'block') return ['Pick a starter block', 'Four weeks of library workouts: three building weeks, then an easier one. You can change any day later.', `<div class="su-list">${choiceList(starterChoices('block', today), pick.block, true)}</div>`];
  if (s === 'days') {
    return ['Which days can you ride?', `Pick at least ${MIN_DAYS}. Rides only go on these days.`,
      `<div class="su-days" role="group" aria-label="Days you can ride">${WEEKDAYS.map((d, i) => `<button type="button" class="su-day${pick.days.includes(i) ? ' on' : ''}" data-day="${i}" aria-pressed="${pick.days.includes(i)}">${d}</button>`).join('')}</div>`];
  }
  if (s === 'cap') return ['On a weekday, how long can a ride be?', 'Every ride in the block fits it, weekends included.', `<div class="su-list">${choiceList(starterChoices('cap', today), String(pick.cap))}</div>`];
  return ['When do you want to start?', BLOCKS[pick.block] ? `${BLOCKS[pick.block].name}, 4 weeks. Days already in your plan stay as they are.` : '', `<div class="su-list">${choiceList(starterChoices('start', today), pick.start)}</div>`];
}

const stepper = (id, value, unit, label) => `<div class="su-num">
    <button type="button" class="su-less" data-step="-1" aria-label="Less">&minus;</button>
    <label class="su-field"><input id="${id}" type="number" inputmode="decimal" value="${value}" aria-label="${label}"><span>${unit}</span></label>
    <button type="button" class="su-more" data-step="1" aria-label="More">+</button>
  </div>`;

/** The question, its help line and its controls for a step. */
function stepHtml(s) {
  if (flow === 'starter') return starterHtml(s);
  const a = answers;
  if (s === 'name') return ['What should we call you?', 'The coach uses it in workout messages. You can leave it empty.',
    `<input id="su-name" class="su-text" type="text" maxlength="30" autocomplete="given-name" placeholder="First name" value="${esc(a.name)}">`];
  if (s === 'ftp') return ['What is your FTP?', 'The most power you can hold for about an hour. Workouts are set from it.',
    `${stepper('su-ftp', a.rampTest ? '' : a.ftp, 'W', 'FTP in watts')}
     <button type="button" class="su-alt${a.rampTest ? ' on' : ''}" id="su-ramp">I don't know it, start with a ramp test</button>`];
  if (s === 'weight') return ['How much do you weigh?', 'Climbs in slope mode use it. ERG workouts don\'t.', stepper('su-kg', a.kg, 'kg', 'Weight in kg')];
  if (s === 'bike') return ['What do you ride?', 'Pick the closest. It sets the weight and wheel; you can change it in the Garage.', `<div class="su-list">${choiceList(bikeChoices(), a.bike)}</div>`];
  if (s === 'gearing') return ['How is it geared?', 'The gears your shifters move through. Not sure? Zwift virtual works with any bike.', `<div class="su-list">${choiceList(gearingChoices(a.bike), a.drivetrain)}</div>`];
  const t = app.trainer, on = t?.state === 'connected';
  return ['Connect your trainer', on ? `Connected: ${esc(t.name || 'trainer')}.` : 'Turn it on and connect it now, or skip and connect it before your first ride.',
    `<button type="button" class="${on ? 'ghost' : 'primary'} su-connect" id="su-connect"${t?.state === 'connecting' ? ' disabled' : ''}>${on ? 'Connected' : t?.state === 'connecting' ? 'Connecting' : 'Connect trainer'}</button>`];
}

/** The Continue button's words and look on this step. */
function nextButton(s, last) {
  if (flow === 'starter') return { label: busy ? 'Building your block' : last ? 'Build my block' : 'Continue', primary: true };
  if (last) return { label: app.trainer?.state === 'connected' ? 'Done' : 'Skip for now', primary: app.trainer?.state === 'connected' };
  return { label: s === 'ftp' && answers.rampTest ? 'Continue with a ramp test' : 'Continue', primary: true };
}

function render() {
  const all = steps(), s = all[step];
  const [q, help, body] = stepHtml(s);
  const nb = nextButton(s, step === all.length - 1);
  const back = step ? '<button type="button" class="ghost" id="su-back">Back</button>' : flow === 'starter' ? '<button type="button" class="ghost" id="su-back">Cancel</button>' : '';
  $('#setup').innerHTML = `<form class="su-card" novalidate>
      <div class="su-top"><span class="su-step">${stepLabel(step, all.length)}</span><span class="su-dots" aria-hidden="true">${all.map((_, i) => `<i class="${i <= step ? 'on' : ''}"></i>`).join('')}</span></div>
      <h2 id="su-q">${q}</h2>
      <p class="su-help">${help}</p>
      <div class="su-body">${body}</div>
      <div class="su-btns">${back}<button type="submit" class="${nb.primary ? 'primary' : 'ghost'}" id="su-next"${done(s) && !busy ? '' : ' disabled'}>${nb.label}</button></div>
    </form>`;
  const picked = $('#setup .su-choice.on');
  const items = targets();
  focus = picked ? items.indexOf(picked) : items.indexOf(/** @type {HTMLElement} */ ($('#su-next')));
  showFocus(true);
  if (s === 'name' && !app.usedNav) $('#su-name').focus({ preventScroll: true }); // typing straight away; the ring stays on Continue
}

/** A weekday tapped on the days step: on or off in place (the ring stays on it), Continue once there are enough. @param {HTMLElement} b */
function pressDay(b) {
  pick.days = toggleDay(pick.days, Number(b.dataset.day));
  const on = pick.days.includes(Number(b.dataset.day));
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
  /** @type {HTMLButtonElement} */ ($('#su-next')).disabled = !starterStepDone('days', pick);
}

/** What the controller ring moves through: every enabled button, top to bottom. */
const targets = () => $$('#setup button').filter((b) => !/** @type {HTMLButtonElement} */ (b).disabled);

function showFocus(scroll = false) {
  const items = targets();
  focus = Math.max(0, Math.min(items.length - 1, focus));
  $$('#setup .focus').forEach((x) => x.classList.remove('focus'));
  const el = items[focus];
  if (el && app.usedNav) { el.classList.add('focus'); if (scroll) el.scrollIntoView?.({ block: 'nearest' }); }
}

/** @param {number} dir */
function bumpNumber(dir) {
  if (flow !== 'first-run') return false;
  const s = SETUP_STEPS[step];
  if (s === 'ftp') { answers.ftp = clampTo((answers.rampTest ? DEFAULT_SETTINGS.ftp : answers.ftp) + dir * FTP_RANGE.step, FTP_RANGE); answers.rampTest = false; }
  else if (s === 'weight') answers.kg = clampTo(answers.kg + dir * KG_RANGE.step, KG_RANGE);
  else return false;
  const f = /** @type {HTMLInputElement} */ ($(s === 'ftp' ? '#su-ftp' : '#su-kg'));
  f.value = String(s === 'ftp' ? answers.ftp : answers.kg);
  $('#su-ramp')?.classList.remove('on');
  /** @type {HTMLButtonElement} */ ($('#su-next')).disabled = !stepDone(s, answers);
  $('#su-next').textContent = 'Continue';
  return true;
}

/** @param {HTMLElement} b */
function press(b) {
  if (b.id === 'su-back') return back();
  if (b.id === 'su-next') return next();
  if (b.dataset.step) return void bumpNumber(Number(b.dataset.step));
  if (b.id === 'su-ramp') { answers.rampTest = true; return next(); }
  if (b.id === 'su-connect') { connect('trainer'); return; }
  if (b.dataset.day) return pressDay(b);
  if (b.dataset.pick && flow === 'starter') {
    const s = STARTER_STEPS[step];
    if (s === 'cap') pick.cap = Number(b.dataset.pick); else pick[s] = b.dataset.pick;
    return next();
  }
  if (b.dataset.pick) {
    if (SETUP_STEPS[step] === 'bike') { if (answers.bike !== b.dataset.pick) answers.drivetrain = ''; answers.bike = b.dataset.pick; }
    else answers.drivetrain = b.dataset.pick;
    return next();
  }
}

function back() {
  if (busy) return;
  if (step > 0) { step--; render(); } else if (flow === 'starter') { closePanel(); applyFocus(); }
}

function next() {
  const all = steps(), s = all[step];
  if (busy || !done(s)) return;
  if (step < all.length - 1) { step++; render(); return; }
  if (flow === 'starter') finishStarter(); else finish();
}

/** Builds and saves the block (deps.startBlock), then Today. On a failure the panel stays, with the answers. */
async function finishStarter() {
  busy = true;
  render();
  const ok = await startBlock(/** @type {import('./starter.js').StarterChoices} */ ({ ...pick }));
  busy = false;
  if (!ok) { if (pick) render(); return; }
  closePanel();
  setTab('today');
  applyFocus();
}

/** Writes the answers (saveSettings: this device now, the plan shortly after), then Today. */
function finish() {
  const a = answers;
  Object.assign(app.settings, setupSettings(a, app.settings));
  saveSettings('first-run');
  closePanel();
  if (a.rampTest) planToday(RAMP_TEST);
  setTab('today');
  applyFocus();
}

/**
 * The Zwift Ride and the keyboard on first-run (js/controls.js 'setup' screen): what = prev | next | less | more |
 * press | back. Up / down move the ring through the buttons; left / right change the number on the FTP and weight
 * steps; A / Enter press the ringed button; B / Esc go back a step.
 * @param {string} what
 */
export function setupAction(what) {
  if (!setupOpen()) return;
  app.usedNav = true;
  if (what === 'prev' || what === 'next') { focus += what === 'prev' ? -1 : 1; showFocus(true); return; }
  if (what === 'less' || what === 'more') { if (!bumpNumber(what === 'less' ? -1 : 1)) { focus += what === 'less' ? -1 : 1; showFocus(true); } return; }
  if (what === 'back') return back();
  if (what === 'press') {
    const el = targets()[focus];
    if (el) press(el);
  }
}
