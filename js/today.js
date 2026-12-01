// @ts-check
// Today and Calendar (#today, #overview, #week, #tab-calendar): the rider overview tiles, the hero (planned workout,
// rest day or done), the Next days strip, the month calendar with the selected day's detail, and the daily coach's call
// on them (WHOOP recovery left the app Nov 28: Agustín quit WHOOP). Moved out of js/app.js Nov 18 (code-health plan step 4) with no change in behavior.
// The day facts and the markup (overview tiles, Next days cards, hero pieces, month grid, day detail, the coach's call) are
// pure: data and a view `v` in, markup out, tested in test/today.mjs.
// `v` = { plan, library, rows, settings, today, gradeHex, zoneHex, prof }, which app.js builds at draw time
// (todayView()): the plan, rides and settings change, the colors follow the light / dark theme. The profile
// charts, meta line, main set phrase and the readout come from js/profile.js, drawn with `v.prof` (their look). The DOM part (renderOverview, renderHero, renderWeek, renderCalendar, plan views) gets app.js
// state and hooks through initToday(). Never import app.js from here.
import { flatten, totalDuration, estimateTSS, isTrack } from './engine/workout.js';
import { loadSeries, ftpEstimate, formLabel, loadNow } from './stats.js';
import { ls, rides } from './store.js';
import { dkey, dayDate, addDays, mondayOf } from './dates.js';
import { fmtTime } from './ridepage.js';
import { LOAD_INFO, infoTip } from './training.js';
import { profileSvg, woMeta, isSim, workSummary, bindProfileHover } from './profile.js';
import { $, esc } from './ui.js';
import { dayEntries, matchDay, doneCounts, isRide, dayTaken } from './planday.js';

// from app.js, set by initToday()
/** @typedef {import('./types.js').TodayDeps} Deps */
/** @typedef {import('./types.js').TodayView} TodayView */
/** @typedef {import('./types.js').Workout} Workout */
/** @typedef {import('./types.js').RideSummary} RideSummary */
/** @typedef {ReturnType<typeof dayInfo>} DayInfo What's planned and ridden on a day. */
/** @type {Deps['app']} */ let app;
/** @type {Deps['view']} */ let view;
/** @type {Deps['isPhone']} */ let isPhone;
/** @type {Deps['syncClient']} */ let syncClient;
/** @type {Deps['syncHint']} */ let syncHint;
/** @type {Deps['startFree']} */ let startFree;
/** @type {Deps['startWorkout']} */ let startWorkout;
/** @type {Deps['openRide']} */ let openRide;
/** @type {Deps['setTab']} */ let setTab;
/** @type {Deps['openStarter']} */ let openStarter;

/** Wires the Calendar's month buttons. Called once from app.js, where that wiring sat, before anything renders. */
/** @param {import('./types.js').TodayDeps} deps */
export function initToday(deps) {
  ({ app, view, isPhone, syncClient, syncHint, startFree, startWorkout, openRide, setTab, openStarter } = deps);
  const shiftMonth = (n) => { const [y, m] = (app.calMonth || dkey(new Date()).slice(0, 7)).split('-').map(Number); const d = new Date(y, m - 1 + n, 1, 12); app.calMonth = dkey(d).slice(0, 7); renderCalendar(); };
  $('#cal-prev').onclick = () => shiftMonth(-1);
  $('#cal-next').onclick = () => shiftMonth(1);
  $('#cal-today').onclick = () => { app.calMonth = null; app.calSel = null; renderCalendar(); };
}

// ------------------------------------------------------------------ rider overview (top of home)
export const fmtHours = (sec) => { const m = Math.round(sec / 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };

/** This week's riding vs plan, fatigue/form, FTP (and the coach card on the phone). Same numbers as the Training tab. */
function renderOverview() {
  $('#overview').innerHTML = overviewHtml(new Date(), isPhone(), view());
}

/** Phone coach card: today's call from the daily coach, text only (Agustín, Nov 28). Empty when the coach hasn't
 *  decided today (rest and strength days, before the morning run). @param {string} key Day key. @param {TodayView} v */
export function coachCardHtml(key, v) {
  const d = v.plan?.daily?.[key];
  if (!d?.reason) return '';
  return `<div class="coach-card"><div class="cc-l">Coach &middot; ${esc(DECISION_LABEL[d.action] || 'Today')}</div><p class="cc-t">${esc(d.reason)}</p></div>`;
}

/**
 * Planned rides done as planned over the `days` before `now` (today counts once ridden). Optional days left out; another
 * ride in its place doesn't count. @param {Date} now @param {TodayView} v
 */
export function planDone(now, v, days = 28) {
  let done = 0, planned = 0;
  for (let i = days - 1; i >= 0; i--) {
    const d = dayInfo(dkey(addDays(now, -i)), v);
    if (d.optional) continue;
    const c = doneCounts(d.rides, d.isToday); // every planned ride of the day once; today's only once ridden
    planned += c.planned;
    done += c.done;
  }
  return { done, planned };
}

/**
 * FTP over the last 90 days (Agustín: "Feels left out"): every ride stores the FTP it was ridden at; the line ends at today's
 * setting. Returns the tile's step line and its sub line.
 * @param {Date} now @param {TodayView} v
 */
function ftpTrend(real, now, v, est) {
  const since = dkey(addDays(now, -90));
  // a ride sits at its day's local noon, but never after now (a ride from earlier this morning would run off the right edge)
  const fp = real.filter((r) => r.ftp && r.id.slice(0, 10) >= since).sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => [Math.min(+dayDate(r.id.slice(0, 10)), +now), r.ftp]);
  fp.push([+now, v.settings.ftp]);
  let ftpViz = '', ftpSub = '';
  if (fp.length > 1) {
    const t0 = fp[0][0], t1 = +now, vs = fp.map((x) => x[1]), lo2 = Math.min(...vs) - 8, hi2 = Math.max(...vs) + 4;
    const X = (t) => ((Math.max(t, t0) - t0) / Math.max(1, t1 - t0)) * 200, Y = (v) => 26 - ((v - lo2) / (hi2 - lo2)) * 22;
    let d = `M${X(fp[0][0]).toFixed(1)},${Y(fp[0][1]).toFixed(1)}`;
    for (let i = 1; i < fp.length; i++) d += ` H${X(fp[i][0]).toFixed(1)} V${Y(fp[i][1]).toFixed(1)}`;
    ftpViz = `<div class="ov-ftp"><svg viewBox="0 0 200 28" preserveAspectRatio="none" aria-hidden="true"><path class="ar" d="${d} V28 H0 Z"/><path d="${d}" vector-effect="non-scaling-stroke"/></svg><i style="top:${((Y(v.settings.ftp) / 28) * 100).toFixed(1)}%"></i></div>`;
    const dW = v.settings.ftp - fp[0][1], from = new Date(fp[0][0]).toLocaleDateString([], { month: 'short', day: 'numeric' });
    ftpSub = dW ? `<b class="${dW > 0 ? 'up' : ''}">${dW > 0 ? '+' : ''}${dW} W</b> since ${from}` : `same since ${from}`;
  } else if (est.fromRamp) ftpSub = `ramp test ${est.fromRamp} W`;
  return { ftpViz, ftpSub };
}

/** The overview tiles at `now`; `ph` = the phone layout (the coach card, then the same three tiles). */
/** @param {Date} now @param {boolean} ph Phone layout. @param {TodayView} v */
export function overviewHtml(now, ph, v) {
  const real = (v.rows || []).filter((r) => !r.demo).map((r) => r.summary);
  const series = loadSeries(real, now, 90);
  const t = series.at(-1) || { ctl: 0, atl: 0, tsb: 0 };
  const monday = mondayOf(now);
  const weekKeys = Array.from({ length: 7 }, (_, i) => dkey(addDays(monday, i)));
  const ridden = real.filter((r) => weekKeys.includes(r.id.slice(0, 10)));
  const doneSec = ridden.reduce((a, r) => a + (r.durSec || 0), 0);
  // Planned = this week's plan workouts, optional days left out.
  const planned = weekKeys.map((k) => dayInfo(k, v)).filter((d) => d.workout && !d.optional);
  const planSec = planned.reduce((a, d) => a + d.rides.reduce((s, x) => s + totalDuration(x.workout), 0), 0); // every ride of the day
  const ld = loadNow(t);
  const est = ftpEstimate(real);
  // Premium look tiles (desktop Nov 13; phone too since Nov 13, 10:45 pm): label on top, number, then one small visual per
  // tile. Desktop: three tiles, the coach's call stays in the hero line. Phone: the coach card above, then the three tiles.
  const dTile = (cls, label, v, viz, sub, info = '') => `<div class="stat ov2 ${cls}">${info ? infoTip(info, label) : ''}<div class="ol">${label}</div><div class="v">${v}</div>${viz}${sub ? `<div class="os">${sub}</div>` : ''}</div>`;
  // this week, Monday to Sunday: ring in the planned workout's zone color, filled once ridden; strength / rest = small dot
  const dayDots = weekKeys.map((k, i) => {
    const d = dayInfo(k, v);
    const st = d.workout ? (d.finished ? 'done' : 'plan') : d.done ? 'done' : 'off';
    return `<span class="wd ${st}${d.isToday ? ' today' : ''}" style="--c:${d.workout ? workoutColor(d.workout, v) : 'var(--ink)'}"><i></i><em>${'MTWTFSS'[i]}</em></span>`;
  }).join('');
  // form on the same fixed -45..+25 scale as the Training strip; marker in whichever of fitness / fatigue is ahead
  const lo = -45, hi = 25, pos = (v) => ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * 100;
  const formViz = `<div class="ov-form"><span class="band" style="left:${pos(-10)}%;width:${pos(5) - pos(-10)}%"></span><span class="zero" style="left:${pos(0)}%"></span><span class="mk ${ld.form >= 0 ? 'fit' : 'fat'}" style="left:${pos(ld.form)}%"></span></div>`;
  const wkg = (v.settings.ftp / (v.settings.riderKg || 77)).toFixed(1);
  const { ftpViz, ftpSub } = ftpTrend(real, now, v, est);
  const html =
    dTile('', 'This week', `${fmtHours(doneSec)}${planSec ? ` <span class="of">/ ${fmtHours(planSec)}</span>` : ''}`, `<div class="ov-week">${dayDots}</div>`, '')
    + (ph
      ? dTile('', 'Form', `${ld.form > 0 ? '+' : ''}${ld.form}`, formViz, formLabel(ld.form).toLowerCase(), `${LOAD_INFO.tsb}<br><br>${LOAD_INFO.atl} Fatigue now: ${ld.fatigue}.`)
        + dTile('', 'FTP', `${v.settings.ftp} <span class="of">W</span>`, ftpViz, `${wkg} W/kg`)
        + coachCardHtml(dkey(now), v) // last: the phone pulls it to the top with order: -1
      : dTile('', 'Form', `${ld.form > 0 ? '+' : ''}${ld.form} <span class="of">${formLabel(ld.form).toLowerCase()}</span>`, formViz, `fitness ${ld.fitness} &middot; fatigue ${ld.fatigue}`, `${LOAD_INFO.tsb}<br><br>${LOAD_INFO.atl} Fatigue now: ${ld.fatigue}.`)
        + dTile('', 'FTP', `${v.settings.ftp} <span class="of">W &middot; <b>${wkg}</b> W/kg</span>`, ftpViz, ftpSub));
  return html;
}

// ------------------------------------------------------------------ plan: week carousel + calendar
// day keys: dkey, dayDate, addDays, mondayOf from js/dates.js

/** @param {Workout} w @param {TodayView} v */
export function workoutColor(w, v) {
  const segs = flatten(w);
  if (segs.every((x) => x.kind === 'sim')) return v.gradeHex(Math.max(...segs.map((x) => x.grade ?? 0))); // slope day = its steepest grade
  const work = Math.max(...segs.filter((x) => x.kind === 'erg' && x.dur >= 30).map((x) => (x.from + x.to) / 2));
  return v.zoneHex(work);
}

/**
 * What's planned and what was ridden on a given date. A day can hold several entries (launch session 9, js/planday.js):
 * `workout` is the first planned ride (what one-entry days always had), `rides` every planned ride with the ride that
 * counts for it (matchDay), `entries` the day as listed. `done` keeps its old meaning (the first ride's own ride, else
 * any ride that day); `finished` is the day's done state: every planned ride ridden (a single ride: `done`, as before).
 * @param {string} key Day key. @param {TodayView} v
 */
export function dayInfo(key, v) {
  const entries = dayEntries(v.plan?.days?.[key]);
  const byId = (id) => v.library.find((x) => x.id === id);
  const ridden = (v.rows || []).filter((r) => !r.demo && r.summary.id.slice(0, 10) === key).map((r) => r.summary);
  const m = matchDay(entries, ridden, (id) => !!byId(id));
  const rides = m.matches.map((x) => ({ ...x, workout: byId(x.id) }));
  const w = rides[0]?.workout;
  const done = w ? (rides[0].exact ? rides[0].ride : ridden[0]) : ridden[0];
  return {
    key, workout: w || null, kind: w ? 'ride' : entries.find((e) => !isRide(e)) ?? entries[0] ?? null,
    note: v.plan?.notes?.[key] || '', ridden, done, optional: (v.plan?.optional || []).includes(key),
    isToday: key === v.today, isPast: key < v.today,
    entries, rides, extra: m.extra, finished: rides.length > 1 ? m.done : !!done, multi: entries.length > 1 && rides.length > 0,
  };
}

/** The ride that counts for entry `i` of a day, with its workout; null for strength, rest or an unknown id. @param {DayInfo} info @param {number} i */
const rideAt = (info, i) => info.rides.find((x) => x.index === i) || null;
/** TSS of the day's rides that count for its entries. @param {DayInfo} info */
const doneTss = (info) => info.rides.reduce((a, x) => a + (x.ride?.tss || 0), 0);
/** A day with several sessions, past and not finished: "Missed", or how many of its rides were missed. @param {DayInfo} info */
const missedText = (info) => {
  const open = info.rides.filter((x) => !x.ride).length;
  return info.optional ? 'Skipped (optional)' : open === info.rides.length ? 'Missed' : `${open} of ${info.rides.length} missed`;
};

/** A Next days card for a day with several sessions: every entry, then the day's state. @param {DayInfo} info @param {TodayView} v */
function multiCardHtml(info, v) {
  const d = dayDate(info.key);
  const body = info.entries.map((e, i) => {
    const x = rideAt(info, i);
    if (x) return `<div class="d-entry${x.ride ? ' ridden' : ''}" style="--c:${workoutColor(x.workout, v)}"><div class="d-name">${esc(x.workout.name)}</div><div class="d-meta">${woMeta(x.workout)}</div></div>`;
    return e === 'strength' ? '<div class="d-entry plain"><div class="d-name muted">Strength</div></div>' : '';
  }).join('');
  const status = info.finished ? `<div class="d-done">&#10003; Done &middot; ${doneTss(info)} TSS</div>`
    : info.isPast ? `<div class="d-missed">${missedText(info)}</div>` : info.optional ? '<div class="d-missed">Optional</div>' : '';
  return `<div class="day multi ${info.isPast ? 'past' : ''} ${info.finished ? 'done' : ''}" data-day="${info.key}" style="--c:${workoutColor(info.workout, v)}" tabindex="0">
    <div class="d-top"><span class="d-dow">${d.toLocaleDateString([], { weekday: 'short' })} ${d.getDate()}</span></div>${body}${status}</div>`;
}

/** @param {DayInfo} info @param {TodayView} v */
export function dayCardHtml(info, v) {
  if (info.multi) return multiCardHtml(info, v);
  const d = dayDate(info.key);
  const dow = d.toLocaleDateString([], { weekday: 'short' });
  let body, status = '';
  // Slim cards for the "Next days" strip (today is the hero above it): name + duration, no chart.
  if (info.workout) {
    const w = info.workout;
    body = `<div class="d-name">${esc(w.name)}</div><div class="d-meta">${woMeta(w)}</div>`;
  } else if (info.kind === 'strength') body = '<div class="d-name muted">Strength</div>';
  else if (info.kind === 'rest') body = '<div class="d-name muted">Rest</div>';
  else body = '<div class="d-name muted">Nothing planned</div>';
  if (info.done) status = `<div class="d-done">&#10003; ${info.done.workoutId === info.workout?.id ? 'Done' : esc(info.done.name)} &middot; ${info.done.tss} TSS</div>`;
  else if (info.workout && info.isPast) status = `<div class="d-missed">${info.optional ? 'Skipped (optional)' : 'Missed'}</div>`;
  else if (info.workout && info.optional) status = '<div class="d-missed">Optional</div>';
  return `<div class="day ${info.workout ? '' : 'nowo'} ${info.isPast ? 'past' : ''} ${info.done ? 'done' : ''}" data-day="${info.key}" style="--c:${info.workout ? workoutColor(info.workout, v) : 'transparent'}" tabindex="0">
    <div class="d-top"><span class="d-dow">${dow} ${d.getDate()}</span></div>${body}${status}</div>`;
}


// Inline so the crank can spin on hover / controller focus (css: .bike-ico). Same drawing as the old icons/bike.png.
export const BIKE_ICO = '<svg class="bike-ico" viewBox="0 0 156 96" aria-hidden="true">'
  + '<g fill="none" stroke="currentColor" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round">'
  + '<circle cx="32.5" cy="64.5" r="25.5"/><circle cx="122.5" cy="64.5" r="25.5"/>'
  + '<path d="M32.5 64.5H73L106 28H56.5zM32.5 64.5L57 28M73 64.5L54 19M100 15L122.5 64.5M100 15L117 12"/></g>'
  + '<rect x="43" y="15" width="25" height="7.5" rx="3.75" fill="currentColor"/>'
  + '<g class="crank"><circle cx="73" cy="64.5" r="7" fill="currentColor"/>'
  + '<path d="M73 51V78" stroke="currentColor" stroke-width="6" stroke-linecap="round"/></g></svg>';
const PLAY_ICO = '<svg class="play-ico" viewBox="0 0 16 18" aria-hidden="true"><path d="M2 1.5v15l13-7.5z"/></svg>';

/** The daily coach's call for today, one line under the profile (desktop; the phone shows it in the coach card). */
/** @param {DayInfo} today @param {TodayView} v */
export function heroCoach(today, v) {
  const decided = coachDecision(today.key, v);
  return decided ? `<div class="hero-coach"><span>${decided.replace(/^<p class="coach-call">|<\/p>$/g, '')}</span></div>` : '';
}

const DONE_ICO = '<svg class="done-ico" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="16"/><path d="M9 16.5l4.8 4.8L23.5 11"/></svg>';
const SEE_ICO = '<svg class="see-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 5-7"/></svg>';

/** Today's hero once the planned ride is done: result headline, the ride's real numbers, See ride + Free ride. */
/** Stat row of a finished ride (done hero, Calendar day): only the numbers the ride has. */
/** @param {Workout | null} w @param {RideSummary} r @param {TodayView} v */
export function rideStatsHtml(w, r, v) {
  const same = !!w && r.workoutId === w.id;
  const c = r.compliance;
  const stat = (v, l, extra = '', cls = '') => `<div class="hs"><div class="v ${cls}">${v}</div><div class="l"><b>${l}</b>${extra ? `<span class="wide-only"> &middot; ${extra}</span>` : ''}</div></div>`;
  return [
    r.durSec != null && stat(fmtTime(r.durSec), 'Time', same ? `plan ${fmtTime(totalDuration(w))}` : ''),
    r.np && stat(`${r.np} W`, 'NP', r.avgP ? `avg ${r.avgP} W` : ''),
    r.tss != null && stat(r.tss, 'TSS', same && !isSim(w) ? `plan ~${estimateTSS(w)}` : ''),
    r.if && stat(Number(r.if).toFixed(2), 'IF', r.kj ? `${r.kj} kJ` : ''),
    r.avgHr && stat(r.avgHr, 'Avg HR', r.maxHr ? `max ${r.maxHr}` : '', 'hr'),
    c && stat(`${c.avg}%`, 'Intervals', `${c.reps} ${c.reps === 1 ? 'rep' : 'reps'} &middot; min ${c.min}%`, c.min >= 95 ? 'ok' : 'warn'),
  ].filter(Boolean).join('');
}

/** "All 3 reps on target." / "Weakest rep at 88% of target." */
export const complianceLine = (c) => !c ? '' : c.min >= 95 ? `All ${c.reps} ${c.reps === 1 ? 'rep' : 'reps'} on target.` : `Weakest rep at ${c.min}% of target.`;

/** @param {Workout | null} w @param {RideSummary} r @param {string} date Day key. @param {TodayView} v */
export function heroDoneBody(w, r, date, v) {
  const same = r.workoutId === w.id;
  const at = r.start ? new Date(r.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const c = r.compliance;
  const sub = !same ? `Instead of ${esc(w.name)}.`
    : complianceLine(c);
  const stats = rideStatsHtml(w, r, v);
  return `<div class="hero-main">
      <div class="hero-text">
        <div class="hero-top"><b>Today</b><span>${date}${at ? ` &middot; ${at}` : ''}</span></div>
        <h2 class="hero-name">${DONE_ICO}<span><span class="ok">Done.</span> ${esc(same ? w.name : r.name)}</span></h2>
        ${sub ? `<p class="hero-desc">${sub}</p>` : ''}
      </div>
      <div class="hero-btns">
        <button class="primary hero-see" id="hero-see">${SEE_ICO}See ride</button>
        <button class="ghost hero-free" id="btn-free"><span class="hs-label">Free ride</span>${BIKE_ICO}</button>
      </div>
    </div>
    ${stats ? `<div class="hero-stats">${stats}</div>` : ''}
    ${same ? `<div class="hero-prof prof-hover">${profileSvg(w, v.prof, 1000, 100)}</div>` : ''}`;
}

/** Phone hero numbers (premium look, Nov 12): the main set's watts big with the set under it, then time and TSS.
 *  Desktop hides .hero-nums and keeps the one-line .hero-meta. Real climbs keep .hero-meta (ascent) on the phone too. */
/** @param {Workout} w @param {string} work The main set phrase. @param {TodayView} v */
export function heroNums(w, work, v) {
  const segs = flatten(w);
  if (isTrack(segs)) return '';
  const dist = segs.filter((x) => x.dist).reduce((a, x) => a + x.dist, 0);
  const mins = Math.round(totalDuration(w) / 60);
  const m = work && work.match(/\sat\s([\d/]+)\sW/);
  const items = [];
  if (m) items.push([m[1], 'W', work.replace(m[0], '').trim(), 'main']);
  items.push([`${dist ? '~' : ''}${mins}`, 'min', 'Time']);
  if (dist) items.push([+(dist / 1000).toFixed(1), 'km', 'Distance']);
  else if (!isSim(w)) items.push([`~${estimateTSS(w)}`, '', 'TSS']);
  return `<div class="hero-nums">${items.map(([v, u, l, c]) => `<div class="hn${c ? ` ${c}` : ''}"><div class="v">${v}${u ? `<small>${u}</small>` : ''}</div><div class="l">${l}</div></div>`).join('')}</div>`;
}

/** Today: a full-width card in the color of the day's main effort, with Start up front and Free ride as the second choice. */
/**
 * True when a signed-in rider's plan has nothing on any day from today on (a new rider, or a plan that ran out):
 * Today then says "No plan yet" instead of "Nothing planned".
 * @param {import('./types.js').Plan | null | undefined} plan @param {string} today day key
 */
export function planEmpty(plan, today) {
  return !Object.entries(plan?.days || {}).some(([k, x]) => k >= today && dayTaken(x));
}

/**
 * Today's hero with no workout: strength, rest, nothing planned, or (signed in, `planEmpty`) no plan yet with Free
 * ride and the Workouts library. `free` = the Start free ride button. `#hero-starter` holds "Pick a
 * starter block" (launch session 6, js/setup.js openStarter), so it shows again whenever the plan runs out.
 * @param {DayInfo} today @param {string} date @param {TodayView} v @param {boolean} signedIn @param {string} free
 */
export function heroOffBody(today, date, v, signedIn, free) {
  const done = today.done ? `<div class="hero-done"><span class="ck">&#10003;</span> ${esc(today.done.name)} &middot; ${today.done.tss} TSS<button class="ghost small hero-done-see" data-ride="${esc(today.done.id)}">See ride</button></div>` : '';
  const top = `<div class="hero-top"><b>Today</b><span>${date}</span></div>`;
  if (signedIn && v.plan && !today.kind && planEmpty(v.plan, v.today)) {
    return `<div class="hero-main">
        <div class="hero-text">
          ${top}
          <h2 class="hero-name">No plan yet</h2>
          <p class="hero-desc">Ride free, or pick a workout from the library.</p>
          ${done}
          <div class="hero-starter" id="hero-starter"><button class="ghost hero-pick" id="hero-pick"><span class="hs-label">Pick a starter block</span></button><span class="hero-pick-note">4 weeks on the days you ride</span></div>
        </div>
        <div class="hero-btns">${free}<button class="ghost hero-lib" id="hero-library"><span class="hs-label">Workouts<span class="wide-only"> library</span></span></button></div>
      </div>`;
  }
  const [name, sub] = today.kind === 'strength' ? ['Strength day', 'Gym day, no ride planned.']
    : today.kind === 'rest' ? ['Rest day', 'Nothing planned. Spin easy if you feel like it.']
    : [v.plan ? 'Nothing planned' : 'No plan loaded', 'Set the grade with D-pad up/down and ride it with your gears.'];
  return `<div class="hero-main">
        <div class="hero-text">
          ${top}
          <h2 class="hero-name">${name}</h2>
          <p class="hero-desc">${sub}</p>
          ${done}
        </div>
        <div class="hero-btns">${free}</div>
      </div>${heroCoach(today, v)}`;
}

/**
 * Today's hero for a planned ride not ridden yet: name, meta, main set, coach note, Start workout + Free ride, the
 * profile and the coach's call. `other` = a ride that day that counts for no planned ride (a free ride), shown as a pill.
 * @param {Workout} w @param {DayInfo} today @param {string} date @param {TodayView} v @param {string} free the Free ride button
 * @param {RideSummary} [other]
 */
export function heroRideBody(w, today, date, v, free, other) {
  const work = workSummary(w, v.prof.ftp);
  const status = other
    ? `<div class="hero-done"><span class="ck">&#10003;</span> ${other.workoutId === w.id ? 'Done' : esc(other.name)} &middot; ${other.tss} TSS<button class="ghost small hero-done-see" data-ride="${esc(other.id)}">See ride</button></div>` : '';
  const start = `<button class="primary hero-start" id="hero-start">${PLAY_ICO}<span class="hs-label">Start workout</span></button>`;
  return `<div class="hero-main">
        <div class="hero-text">
          <div class="hero-top"><b>Today</b><span>${date}</span></div>
          <h2 class="hero-name">${esc(w.name)}${w._source === 'coach' ? ' <span class="tag coach">coach</span>' : ''}</h2>
          <div class="hero-meta">${woMeta(w)}${work ? ` &middot; ${work}` : ''}</div>${heroNums(w, work, v)}
          ${today.note ? `<p class="hero-desc"><b>Coach:</b> ${esc(today.note)}</p>` : w.description ? `<p class="hero-desc">${esc(w.description)}</p>` : ''}
          ${status}
        </div>
        <div class="hero-btns">${start}${free}</div>
      </div>
      <div class="hero-prof prof-hover">${profileSvg(w, v.prof, 1000, 100)}</div>
      ${heroCoach(today, v)}`;
}

/**
 * The rest of a day with several sessions, under the hero (launch session 9): each other ride with its own Start, or
 * Done and See ride once ridden; strength as a plain line. `skip` = the entry the hero itself shows.
 * @param {DayInfo} info @param {number} skip @param {TodayView} v
 */
export function heroMoreHtml(info, skip, v) {
  const rows = info.entries.map((e, i) => {
    if (i === skip) return '';
    const x = rideAt(info, i);
    if (!x) return e === 'strength' ? '<div class="hm-row plain"><span class="hm-dot"></span><div class="hm-text"><div class="hm-name">Strength</div><div class="hm-meta">Gym session</div></div></div>' : '';
    const w = x.workout;
    const right = x.ride
      ? `<span class="hm-done"><span class="ck">&#10003;</span> ${x.exact ? 'Done' : esc(x.ride.name)} &middot; ${x.ride.tss} TSS</span><button class="ghost small hm-see" data-ride="${esc(x.ride.id)}">See ride</button>`
      : `<button class="primary small hm-start" data-entry="${i}">${PLAY_ICO}<span class="hs-label">Start</span></button>`;
    return `<div class="hm-row${x.ride ? ' ridden' : ''}" style="--c:${workoutColor(w, v)}"><span class="hm-dot"></span><div class="hm-text"><div class="hm-name">${esc(w.name)}</div><div class="hm-meta">${woMeta(w)}</div></div>${right}</div>`;
  }).join('');
  return rows ? `<div class="hero-more" aria-label="Also today"><div class="hm-head">Also today</div>${rows}</div>` : '';
}

/**
 * Today with several sessions: the first ride not ridden yet is the hero (or, all ridden, the done hero for the first
 * ride), and every other entry sits under it (heroMoreHtml).
 * @param {HTMLElement} el @param {string} src @param {DayInfo} today @param {string} date @param {TodayView} v @param {(primary: boolean) => string} free
 */
function renderHeroMulti(el, src, today, date, v, free) {
  const now = today.rides.find((x) => !x.ride);
  const top = now || today.rides[0];
  const w = top.workout;
  const more = heroMoreHtml(today, top.index, v);
  if (now) {
    const body = heroRideBody(w, today, date, v, free(false), today.extra[0]) + more;
    el.innerHTML = `${src}<section class="hero multi${body.includes('hero-nums') ? ' has-nums' : ''}" style="--c:${workoutColor(w, v)}" aria-label="Today">${body}</section>`;
    const s = $('#hero-start');
    s.onclick = () => startWorkout(w, 1, s);
  } else {
    el.innerHTML = `${src}<section class="hero done multi" style="--c:${workoutColor(w, v)}" aria-label="Today, done">${heroDoneBody(w, top.ride, date, v)}${more}</section>`;
    $('#hero-see').onclick = () => openRide(top.ride.id);
  }
  $('#btn-free').onclick = (e) => startFree(/** @type {HTMLElement} */ (e.currentTarget));
  el.querySelectorAll('.hero-done-see, .hm-see').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => openRide(b.dataset.ride)));
  el.querySelectorAll('.hm-start').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => startWorkout(rideAt(today, +b.dataset.entry).workout, 1, b)));
  if (now || top.exact) bindProfileHover(el.querySelector('.hero-prof'), w, v.prof);
}

export function renderHero() {
  const el = $('#today');
  const v = view();
  const today = dayInfo(dkey(new Date()), v);
  const w = today.workout;
  const date = dayDate(today.key).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const src = !syncClient()
    ? `<p class="plan-src">Signed out: your plan and history are private. ${syncHint()} in <a href="#" data-open-settings="sync">Settings</a> to see them.</p>`
    : !app.plan ? ''
    : app.coachError ? `<p class="plan-src">Couldn't load the coach plan (${esc(app.coachError.slice(0, 80))}). Showing the last saved copy. Check sync in <a href="#" data-open-settings="sync">Settings</a>.</p>` : '';
  const free = (primary) => `<button class="${primary ? 'primary' : 'ghost'} hero-free" id="btn-free"><span class="hs-label">${primary ? 'Start free ride' : 'Free ride'}</span>${BIKE_ICO}</button>`;
  if (today.multi) { renderHeroMulti(el, src, today, date, v, free); return; }
  // Done = the planned workout, or another structured workout in its place (e.g. a Zone 2 swap).
  // A free ride alone leaves today's workout open.
  const doneRide = w && (today.ridden.find((r) => r.workoutId === w.id) || today.ridden.find((r) => r.workoutId));
  if (doneRide) {
    // Done: a quiet sheet card with the ride's real numbers (Next days below shows what's next).
    el.innerHTML = `${src}<section class="hero done" style="--c:${workoutColor(w, v)}" aria-label="Today, done">${heroDoneBody(w, doneRide, date, v)}</section>`;
    $('#btn-free').onclick = (e) => startFree(/** @type {HTMLElement} */ (e.currentTarget));
    $('#hero-see').onclick = () => openRide(doneRide.id);
    if (doneRide.workoutId === w.id) bindProfileHover(el.querySelector('.hero-prof'), w, v.prof);
    return;
  }
  const body = w ? heroRideBody(w, today, date, v, free(false), today.done) : heroOffBody(today, date, v, !!syncClient(), free(true));
  el.innerHTML = `${src}<section class="hero ${w ? '' : 'nowo'}${body.includes('hero-nums') ? ' has-nums' : ''}" style="--c:${w ? workoutColor(w, v) : 'transparent'}" aria-label="Today">${body}</section>`;
  $('#btn-free').onclick = (e) => startFree(/** @type {HTMLElement} */ (e.currentTarget));
  el.querySelectorAll('.hero-done-see').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => openRide(b.dataset.ride)));
  const s = $('#hero-start');
  if (s) s.onclick = () => startWorkout(w, 1, s);
  const lib = $('#hero-library');
  if (lib) lib.onclick = () => setTab('workouts');
  const pick = $('#hero-pick');
  if (pick) pick.onclick = () => openStarter();
  if (w) bindProfileHover(el.querySelector('.hero-prof'), w, v.prof);
}

export function renderWeek() {
  const el = $('#week');
  const v = view();
  renderHero();
  renderOverview();
  if (!app.plan) { el.classList.add('hidden'); return; }
  // Re-renders (plan reload, tab switch) keep the scroll position;
  // only a new day (or the first render) starts the strip at tomorrow again.
  const prev = $('#week-strip');
  const keepScroll = prev && prev.dataset.start === dkey(new Date()) ? prev.scrollLeft : 0;
  el.classList.remove('hidden');
  // Today lives in the hero; the strip is the next 13 days (history lives in Calendar and Training).
  const start = new Date(); start.setHours(12, 0, 0, 0);
  const days = Array.from({ length: 13 }, (_, i) => dayInfo(dkey(addDays(start, i + 1)), v));
  el.innerHTML = `<div class="week-head"><h3 class="eyebrow">Next days</h3>
    <div class="row-btns"><button class="ghost small" data-scroll="-1" aria-label="Earlier">&lsaquo;</button><button class="ghost small" data-scroll="1" aria-label="Later">&rsaquo;</button></div></div>
    <div class="week-strip" id="week-strip" data-start="${dkey(start)}">${days.map((d) => dayCardHtml(d, v)).join('')}</div>`;
  const strip = $('#week-strip');
  el.querySelectorAll('[data-scroll]').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => strip.scrollBy({ left: +b.dataset.scroll * strip.clientWidth * 0.8, behavior: 'smooth' })));
  const back = /** @type {HTMLButtonElement} */ (el.querySelector('[data-scroll="-1"]'));
  const syncBack = () => (back.disabled = strip.scrollLeft <= 4);
  strip.addEventListener('scroll', syncBack, { passive: true });
  strip.scrollLeft = keepScroll;
  syncBack();
  bindDayCards(el);
}

function bindDayCards(root) {
  root.querySelectorAll('[data-startday]').forEach((/** @type {HTMLElement} */ b) => (b.onclick = (e) => { e.stopPropagation(); const i = dayInfo(b.dataset.startday, view()); if (i.workout) startWorkout(i.workout); }));
  root.querySelectorAll('.day[data-day], .cal-cell[data-day]').forEach((/** @type {HTMLElement} */ c) => (c.onclick = () => { app.calMonth = c.dataset.day.slice(0, 7); app.calSel = c.dataset.day; setTab('calendar'); }));
}

export function renderCalendar() {
  const now = new Date();
  const v = view();
  const ym = app.calMonth || dkey(now).slice(0, 7);
  const [y, m] = ym.split('-').map(Number);
  const first = new Date(y, m - 1, 1, 12);
  const sel = app.calSel || dkey(now);
  $('#cal-title').textContent = first.toLocaleDateString([], { month: 'long', year: 'numeric' });
  $('#cal-grid').innerHTML = calGridHtml(ym, sel, v);
  $('#cal-grid').querySelectorAll('.cal-cell').forEach((/** @type {HTMLElement} */ c) => (c.onclick = () => { app.calSel = c.dataset.day; if (c.dataset.day.slice(0, 7) !== ym) app.calMonth = c.dataset.day.slice(0, 7); renderCalendar(); }));
  // detail for the selected day
  const info = dayInfo(sel, v);
  $('#cal-detail').innerHTML = calDayHtml(sel, v);
  $('#cal-detail').style.setProperty('--c', info.workout ? workoutColor(info.workout, v) : 'transparent'); // phone: soft glow in the day's color
  $('#cal-detail').querySelectorAll('[data-ride]').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => openRide(b.dataset.ride)));
  $('#cal-detail').querySelectorAll('[data-startday]').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => startWorkout(info.workout)));
  if (info.multi) {
    // several sessions: each ride's own Start and profile, by its place in the day
    $('#cal-detail').querySelectorAll('[data-startentry]').forEach((/** @type {HTMLElement} */ b) => (b.onclick = () => startWorkout(rideAt(info, +b.dataset.startentry).workout)));
    $('#cal-detail').querySelectorAll('.cal-prof[data-entry]').forEach((/** @type {HTMLElement} */ p) => bindProfileHover(p, rideAt(info, +p.dataset.entry).workout, v.prof));
  } else if (info.workout) bindProfileHover($('#cal-detail .cal-prof'), info.workout, v.prof);
}

/** A month grid cell for a day with several sessions: a chip per entry, then the day's state.
 *  @param {DayInfo} info @param {Date} d @param {number} m the month shown (1-12) @param {string} sel @param {TodayView} v */
function calCellMulti(info, d, m, sel, v) {
  const chips = info.entries.map((e, i) => {
    const x = rideAt(info, i);
    if (x) return `<div class="cal-chip" style="--c:${workoutColor(x.workout, v)}">${esc(x.workout.name)}<span>${Math.round(totalDuration(x.workout) / 60)}'</span></div>`;
    return e === 'strength' ? '<div class="cal-chip ghost">Strength</div>' : '';
  }).join('');
  const done = info.finished ? `<div class="cal-done">&#10003; ${doneTss(info)} TSS</div>`
    : info.isPast ? `<div class="cal-missed">${missedText(info).toLowerCase()}</div>`
      : info.rides.some((x) => x.ride) ? `<div class="cal-done">&#10003; ${info.rides.filter((x) => x.ride).length} of ${info.rides.length}</div>`
        : info.optional ? '<div class="cal-missed">optional</div>' : '';
  return `<div class="cal-cell ${d.getMonth() !== m - 1 ? 'other' : ''} ${info.isToday ? 'today' : ''} ${info.key === sel ? 'sel' : ''}" data-day="${info.key}">
        <div class="cal-num">${d.getDate()}</div>${chips}${done}</div>`;
}

/** The month grid (Monday first, up to six weeks) for `ym` = "YYYY-MM", with the day `sel` selected. */
/** @param {string} ym 'YYYY-MM'. @param {string} sel Day key. @param {TodayView} v */
export function calGridHtml(ym, sel, v) {
  const [y, m] = ym.split('-').map(Number);
  const first = new Date(y, m - 1, 1, 12);
  const start = mondayOf(first);
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = addDays(start, i);
    if (i >= 35 && d.getMonth() !== m - 1) break;
    cells.push(d);
  }
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<div class="cal-dow">${d}</div>`).join('') +
    cells.map((d) => {
      const info = dayInfo(dkey(d), v);
      if (info.multi) return calCellMulti(info, d, m, sel, v);
      const chip = info.workout ?`<div class="cal-chip" style="--c:${workoutColor(info.workout, v)}">${esc(info.workout.name)}<span>${Math.round(totalDuration(info.workout) / 60)}'</span></div>`
        : info.kind === 'strength' ? '<div class="cal-chip ghost">Strength</div>' : info.kind === 'rest' ? '<div class="cal-chip ghost">Rest</div>' : '';
      const done = info.done ? `<div class="cal-done">&#10003; ${info.done.tss} TSS</div>` : info.workout && info.isPast ? `<div class="cal-missed">${info.optional ? 'optional' : 'missed'}</div>` : info.optional ? '<div class="cal-missed">optional</div>' : '';
      return `<div class="cal-cell ${d.getMonth() !== m - 1 ? 'other' : ''} ${info.isToday ? 'today' : ''} ${info.key === sel ? 'sel' : ''}" data-day="${info.key}">
        <div class="cal-num">${d.getDate()}</div>${chip}${done}</div>`;
    }).join('');
}

/** The selected day's detail: the result once the planned workout is ridden, else the plan; then the coach's call and
 *  any other rides that day. */
/** @param {string} sel Day key. @param {TodayView} v */
export function calDayHtml(sel, v) {
  const info = dayInfo(sel, v);
  const date = dayDate(sel).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  if (info.multi) return `<h3>${date}</h3>${calMultiHtml(info, v)}`;
  let html = `<h3>${date}</h3>`;
  // The planned workout already ridden: lead with the result, not the plan (no Start, no pre-ride coach note).
  const doneRide = info.workout && info.ridden.find((r) => r.workoutId === info.workout.id);
  if (doneRide) {
    const w = info.workout, r = doneRide;
    const at = r.start ? new Date(r.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const sub = [complianceLine(r.compliance), at && `Ridden at ${at}.`].filter(Boolean).join(' ');
    html += `<div class="cal-wo cal-done-wo">
      <div class="cal-done-head">${DONE_ICO}<div><div class="cal-done-name"><span class="ok">Done.</span> ${esc(w.name)}</div>${sub ? `<div class="cal-done-sub">${sub}</div>` : ''}</div></div>
      <div class="hero-stats cal-stats">${rideStatsHtml(w, r, v)}</div>
      <div class="cal-prof prof-hover">${profileSvg(w, v.prof, 600, 60)}</div>
      <button class="primary small cal-see-main" data-ride="${esc(r.id)}">${SEE_ICO}See ride</button></div>`;
  } else if (info.workout) {
    const w = info.workout;
    html += `<div class="cal-wo"><div class="wo-top"><div class="wo-name">${esc(w.name)}</div><div class="wo-meta">${woMeta(w)}</div></div><div class="cal-prof prof-hover">${profileSvg(w, v.prof, 600, 60)}</div>
      ${info.note && !info.isPast ? `<p><b>Coach:</b> ${esc(info.note)}</p>` : ''}<p class="muted">${esc(w.description)}</p>
      ${info.isPast ? `<p class="cal-missed-line">${info.optional ? 'Skipped (optional).' : 'Missed.'}</p>` : ''}
      <button class="${info.isPast ? 'ghost' : 'primary'} small" data-startday="${sel}">${info.isToday ? 'Start' : 'Ride it now'}</button></div>`;
  } else html += `<p class="muted">${info.kind === 'strength' ? 'Strength day: no ride planned.' : info.kind === 'rest' ? 'Rest day.' : 'Nothing planned.'}</p>`;
  html += coachDecision(sel, v);
  for (const r of info.ridden.filter((x) => x !== doneRide)) html += calRideLine(r);
  return html;
}

/** One planned ride of a day in the day detail: its result once ridden as planned, else the plan with its own Start
 *  (`data-startentry`, the entry's place in the day). @param {DayInfo} info @param {ReturnType<typeof rideAt> & {}} x @param {TodayView} v */
function calEntryHtml(info, x, v) {
  const w = x.workout;
  if (x.exact) {
    const r = x.ride;
    const at = r.start ? new Date(r.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const sub = [complianceLine(r.compliance), at && `Ridden at ${at}.`].filter(Boolean).join(' ');
    return `<div class="cal-wo cal-done-wo" style="--c:${workoutColor(w, v)}">
      <div class="cal-done-head">${DONE_ICO}<div><div class="cal-done-name"><span class="ok">Done.</span> ${esc(w.name)}</div>${sub ? `<div class="cal-done-sub">${sub}</div>` : ''}</div></div>
      <div class="hero-stats cal-stats">${rideStatsHtml(w, r, v)}</div>
      <div class="cal-prof prof-hover" data-entry="${x.index}">${profileSvg(w, v.prof, 600, 60)}</div>
      <button class="primary small cal-see-main" data-ride="${esc(r.id)}">${SEE_ICO}See ride</button></div>`;
  }
  return `<div class="cal-wo" style="--c:${workoutColor(w, v)}"><div class="wo-top"><div class="wo-name">${esc(w.name)}</div><div class="wo-meta">${woMeta(w)}</div></div><div class="cal-prof prof-hover" data-entry="${x.index}">${profileSvg(w, v.prof, 600, 60)}</div>
      <p class="muted">${esc(w.description)}</p>
      ${info.isPast ? `<p class="cal-missed-line">${info.optional ? 'Skipped (optional).' : x.ride ? `Ridden as ${esc(x.ride.name)}.` : 'Missed.'}</p>` : ''}
      <button class="${info.isPast ? 'ghost' : 'primary'} small" data-startentry="${x.index}">${info.isToday ? 'Start' : 'Ride it now'}</button></div>`;
}

/** The day detail of a day with several sessions: the coach note, every entry in order (each ride with its own button,
 *  strength as a plain line), the coach's call, then rides that day that count for no entry. @param {DayInfo} info @param {TodayView} v */
function calMultiHtml(info, v) {
  const open = info.rides.some((x) => !x.exact);
  let html = info.note && !info.isPast && open ? `<p class="cal-note"><b>Coach:</b> ${esc(info.note)}</p>` : '';
  info.entries.forEach((e, i) => {
    const x = rideAt(info, i);
    if (x) html += calEntryHtml(info, x, v);
    else if (e === 'strength') html += '<p class="muted cal-strength">Strength session.</p>';
  });
  html += coachDecision(info.key, v);
  const counted = new Set(info.rides.filter((x) => x.exact).map((x) => x.ride));
  for (const r of info.ridden.filter((x) => !counted.has(x))) html += calRideLine(r);
  return html;
}

/** Another ride on the day, one line with See ride. @param {RideSummary} r */
const calRideLine = (r) => `<div class="cal-ride">&#10003; <b>${esc(r.name)}</b> &middot; ${fmtTime(r.durSec)}${r.np != null ? ` &middot; NP ${r.np} W` : ''} &middot; TSS ${r.tss}${r.tssFrom === 'hr' ? ' (from HR)' : ''}${r.avgHr ? ` &middot; HR ${r.avgHr}` : ''}${r.compliance ? ` &middot; intervals ${r.compliance.avg}% (min ${r.compliance.min}%)` : ''}<button class="ghost small cal-see" data-ride="${esc(r.id)}">${SEE_ICO}See ride</button></div>`;

// ------------------------------------------------------------------ the daily coach's call
export const DECISION_LABEL = { kept: 'Ride as planned', scaled: 'Adjusted', swapped: 'Swapped', moved: 'Moved', rest: 'Rest instead' };

/** The daily coach run's decision for a day (plan.daily[key]), as HTML. */
/** @param {string} key Day key. @param {TodayView} v */
export function coachDecision(key, v) {
  const d = v.plan?.daily?.[key];
  if (!d?.reason) return '';
  const label = DECISION_LABEL[d.action] || 'Coach';
  return `<p class="coach-call"><span class="tag coach">coach &middot; ${esc(label)}</span> ${esc(d.reason)}</p>`;
}

export async function refreshPlanViews() {
  app.rows = await trainingRows();
  renderWeek();
  if (app.tab === 'calendar') renderCalendar();
}

export async function trainingRows() {
  if (!syncClient()) return []; // ride history is private: nothing shows signed out, not even a cached copy
  const remote = ls.get('remoteIndex', []);
  let local = [];
  try { local = (await rides.list()).filter((r) => r.status === 'done' || r.status === 'inprogress'); } catch { /* no idb */ }
  const gone = new Set(ls.get('pendingDeletes', [])); // deleted here, the server not told yet
  const rows = new Map();
  for (const r of remote) if (!gone.has(r.id)) rows.set(r.id, { summary: r, synced: true });
  for (const l of local) {
    if (!l.summary?.id || gone.has(l.summary.id)) continue; // rides from before history tracking; deleted ones
    const row = rows.get(l.summary.id) || { summary: l.summary, synced: false };
    row.local = l;
    row.demo = l.demo;
    if (l.status === 'inprogress') row.interrupted = true;
    rows.set(l.summary.id, row);
  }
  return [...rows.values()].sort((x, y) => (x.summary.id < y.summary.id ? 1 : -1));
}
