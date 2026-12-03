// @ts-check
// Smart trainer over FTMS (Fitness Machine Service), with Cycling Power as a
// fallback/supplement for power, cadence and wheel data. Trainers without FTMS (older Tacx: NEO 2T and others)
// are controlled with Tacx FE-C over BLE instead (js/ble/fec.js).

import { BleDevice, uuid16, logMsg, hex } from './base.js';
import { ZwiftHubLink, ZP_SERVICES } from './zwifthub.js';
import { FEC_SERVICE, FEC_RX, FEC_TX, fecCmd, parseFec } from './fec.js';

export const FTMS = uuid16(0x1826);
export const CPS = uuid16(0x1818);
const IBD = uuid16(0x2ad2);       // Indoor Bike Data
const FTMS_CP = uuid16(0x2ad9);   // Fitness Machine Control Point
const FTMS_STATUS = uuid16(0x2ada);
const CPM = uuid16(0x2a63);       // Cycling Power Measurement

/** Parse FTMS Indoor Bike Data. Returns only the fields present. */
export function parseIndoorBikeData(dv) {
  const flags = dv.getUint16(0, true);
  let o = 2;
  const r = {};
  if (!(flags & 0x0001)) { r.speedKmh = dv.getUint16(o, true) / 100; o += 2; } // bit0 = "more data": speed present when 0
  if (flags & 0x0002) o += 2; // average speed
  if (flags & 0x0004) { r.cadence = dv.getUint16(o, true) / 2; o += 2; }
  if (flags & 0x0008) o += 2; // average cadence
  if (flags & 0x0010) { r.distance = dv.getUint16(o, true) | (dv.getUint8(o + 2) << 16); o += 3; }
  if (flags & 0x0020) { r.resistance = dv.getInt16(o, true); o += 2; }
  if (flags & 0x0040) { r.power = dv.getInt16(o, true); o += 2; }
  if (flags & 0x0080) o += 2; // average power
  if (flags & 0x0100) o += 5; // expended energy
  if (flags & 0x0200) { r.hr = dv.getUint8(o); o += 1; }
  return r;
}

/** Parse Cycling Power Measurement: power plus raw wheel/crank revolution data. */
export function parseCyclingPower(dv) {
  const flags = dv.getUint16(0, true);
  let o = 2;
  const r = { power: dv.getInt16(o, true) };
  o += 2;
  if (flags & 0x0001) o += 1;
  if (flags & 0x0004) o += 2;
  if (flags & 0x0010) { r.wheelRevs = dv.getUint32(o, true); r.wheelTime = dv.getUint16(o + 4, true); o += 6; }
  if (flags & 0x0020) { r.crankRevs = dv.getUint16(o, true); r.crankTime = dv.getUint16(o + 2, true); o += 4; }
  return r;
}

/** Turns cumulative crank revolution events into rpm. */
export class CrankCadence {
  constructor() { this.last = null; this.rpm = 0; this.stale = 0; }
  update(revs, time) {
    if (this.last) {
      const dr = (revs - this.last.revs + 0x10000) & 0xffff;
      const dt = ((time - this.last.time + 0x10000) & 0xffff) / 1024;
      if (dr > 0 && dt > 0) { this.rpm = (dr / dt) * 60; this.stale = 0; }
      else if (++this.stale > 3) this.rpm = 0;
    }
    this.last = { revs, time };
    return this.rpm;
  }
}

export const cmd = {
  requestControl: () => [0x00],
  reset: () => [0x01],
  start: () => [0x07],
  setTargetPower: (w) => { const b = new DataView(new ArrayBuffer(3)); b.setUint8(0, 0x05); b.setInt16(1, Math.round(w), true); return new Uint8Array(b.buffer); },
  // grade fraction, crr, cw (kg/m), wind m/s
  setSim: (grade, crr = 0, cw = 0, wind = 0) => {
    const b = new DataView(new ArrayBuffer(7));
    b.setUint8(0, 0x11);
    b.setInt16(1, Math.round(wind * 1000), true);
    b.setInt16(3, Math.max(-32768, Math.min(32767, Math.round(grade * 10000))), true); // 0.01 % units
    b.setUint8(5, Math.max(0, Math.min(255, Math.round(crr * 10000))));
    b.setUint8(6, Math.max(0, Math.min(255, Math.round(cw * 100))));
    return new Uint8Array(b.buffer);
  },
};

export class Trainer extends BleDevice {
  constructor() {
    super('trainer');
    this.data = { power: 0, cadence: 0, speedKmh: 0, hr: 0 };
    this.cp = null;
    this._pending = null;
    this._busy = false;
    this.lastCmd = null;
    this.crank = new CrankCadence();
    this.hasFtmsCadence = false;
    this.mode = null;
    /** @type {number | undefined} latest ERG watts or grade, for _restore() */
    this._target = undefined;
    this.proto = 'ftms'; // 'ftms', or 'fec' for a Tacx trainer without FTMS (set on connect)
    this._wr = true;     // control writes with response (FE-C: only when the characteristic offers it)
    this.useZwift = true; // try the Zwift trainer protocol (shifting in the trainer); app.js sets it from settings
    this.zwift = null;    // ZwiftHubLink once the trainer answered the handshake
  }

  static requestOptions() {
    return {
      // Tacx trainers often advertise only their FE-C service and their name, not FTMS: without the last three
      // filters a NEO 2T never shows in the chooser (Dec 3, a friend's NEO 2T).
      filters: [{ services: [FTMS] }, { namePrefix: 'KICKR' }, { services: [FEC_SERVICE] }, { namePrefix: 'Tacx' }, { namePrefix: 'NEO' }],
      optionalServices: [FTMS, CPS, FEC_SERVICE, uuid16(0x180a), uuid16(0x180f), ...ZP_SERVICES, 'a026ee0b-0a7d-4ab3-97fa-f1500f9feb8b'],
    };
  }

  async setup() {
    let ftms = null;
    try { ftms = await this.server.getPrimaryService(FTMS); } catch { /* no FTMS: Tacx FE-C, below */ }
    if (!ftms) { await this._setupFec(); return; }
    this.proto = 'ftms'; this._wr = true;
    const ibd = await ftms.getCharacteristic(IBD);
    ibd.addEventListener('characteristicvaluechanged', (e) => this._onIbd(e.target.value));
    await ibd.startNotifications();

    this.cp = await ftms.getCharacteristic(FTMS_CP);
    this.cp.addEventListener('characteristicvaluechanged', (e) => this._onCpResponse(e.target.value));
    await this.cp.startNotifications(); // indications

    try {
      const st = await ftms.getCharacteristic(FTMS_STATUS);
      st.addEventListener('characteristicvaluechanged', (e) => logMsg('trainer', `status ${hex(e.target.value)}`));
      await st.startNotifications();
    } catch { /* optional */ }

    await this._setupCps();

    await this.write(this.cp, cmd.requestControl());
    await this.write(this.cp, cmd.start());
    await this._restore();

    // Zwift trainer protocol: virtual shifting done by the trainer itself. Falls back to FTMS (shifting in Rodillo)
    // when the trainer has no such service or doesn't answer in 3 s.
    this.zwift = null;
    if (this.useZwift) {
      const link = new ZwiftHubLink(this);
      // zwiftTimeoutMs: only test/ble-mock.mjs sets it (a shorter wait)
      if (await link.start(/** @type {Trainer & { zwiftTimeoutMs?: number }} */ (this).zwiftTimeoutMs || 3000)) this.zwift = link;
    }
  }

  /** Cycling Power, for cadence when the trainer's own data has none. */
  async _setupCps() {
    try {
      const cps = await this.server.getPrimaryService(CPS);
      const m = await cps.getCharacteristic(CPM);
      m.addEventListener('characteristicvaluechanged', (e) => this._onCpm(e.target.value));
      await m.startNotifications();
    } catch { logMsg('trainer', 'no cycling power service (fine)'); }
  }

  /** A trainer without FTMS: Tacx FE-C over BLE for data, ERG and slope. No Zwift protocol (shifting stays in Rodillo). */
  async _setupFec() {
    let svc;
    try { svc = await this.server.getPrimaryService(FEC_SERVICE); } catch {
      throw new Error(`${this.name} has neither FTMS nor Tacx FE-C, so Rodillo can't set ERG or slope on it.`);
    }
    this.proto = 'fec';
    this.zwift = null;
    const rx = await svc.getCharacteristic(FEC_RX);
    rx.addEventListener('characteristicvaluechanged', (e) => this._onFec(e.target.value));
    await rx.startNotifications();
    this.cp = await svc.getCharacteristic(FEC_TX);
    this._wr = this.cp.properties ? !!this.cp.properties.write : true;
    await this._setupCps();
    logMsg('trainer', 'no FTMS: using Tacx FE-C');
    // Wind and drafting off, like FTMS's zeroed cw: the app models drag itself. Kept by the trainer for every grade after.
    await this.write(this.cp, fecCmd.setWind(0, 0, 1), this._wr);
    await this._restore();
  }

  /**
   * After a (re)connect, send the latest ERG target or grade again, encoded for this trainer's protocol: a target set
   * before the first connect was made before Rodillo knew whether the trainer speaks FTMS or FE-C.
   */
  async _restore() {
    if (!this.lastCmd || this._target === undefined) return;
    const fec = this.proto === 'fec';
    if (this.mode === 'erg') this.lastCmd = fec ? fecCmd.setTargetPower(this._target) : cmd.setTargetPower(this._target);
    else if (this.mode === 'sim') this.lastCmd = fec ? fecCmd.setTrack(this._target, 0) : cmd.setSim(this._target, 0, 0, 0);
    await this.write(this.cp, this.lastCmd, this._wr);
  }

  _onFec(dv) {
    const r = parseFec(dv);
    if (!r) return;
    if (r.status) { if (r.status[1] !== 0) logMsg('trainer', `FE-C command 0x${r.status[0].toString(16)} result ${r.status[1]}`); return; }
    if (r.cadence !== undefined) this.hasFtmsCadence = true;
    Object.assign(this.data, r);
    this.data.t = performance.now();
    this.emit('data', this.data);
  }

  /** True when slope riding goes through the Zwift protocol (the trainer does the gearing). */
  get zwiftShifting() { return !!this.zwift?.ok && this.state === 'connected'; }

  /** Slope with virtual gearing in the trainer (Zwift protocol). grade as a fraction, gearRatio = ring / cog. */
  setZwiftSim(p) {
    if (!this.zwift) return;
    if (this.mode !== 'zwift') { this.zwift.reset(); this.mode = 'zwift'; this.lastCmd = null; this._lastGrade = null; }
    this.zwift.setSim(p);
  }

  _onIbd(dv) {
    const r = parseIndoorBikeData(dv);
    if (r.cadence !== undefined) this.hasFtmsCadence = true;
    Object.assign(this.data, r);
    this.data.t = performance.now();
    this.emit('data', this.data);
  }

  _onCpm(dv) {
    const r = parseCyclingPower(dv);
    if (!this.hasFtmsCadence && r.crankRevs !== undefined) this.data.cadence = this.crank.update(r.crankRevs, r.crankTime);
  }

  _onCpResponse(dv) {
    if (dv.getUint8(0) !== 0x80) return;
    const op = dv.getUint8(1), res = dv.getUint8(2);
    if (res !== 0x01) {
      logMsg('trainer', `control point op 0x${op.toString(16)} result ${res}`);
      if (res === 0x05) { // control not permitted: re-request, and send a refused target again on the next tick
        this.write(this.cp, cmd.requestControl()).catch(() => {});
        if (op === 0x05 || op === 0x11) this._forgetSent();
      }
    }
  }

  /** The trainer didn't take the last target: forget it so the next setErg / setGrade (every engine tick) resends it. */
  _forgetSent() { this._lastErg = null; this._lastGrade = null; }

  /** Send a control command, coalescing so only the latest pending one is sent. */
  _send(bytes) {
    this.lastCmd = bytes;
    if (!this.cp || this.state !== 'connected') return;
    if (this._busy) { this._pending = bytes; return; }
    this._busy = true;
    this.write(this.cp, bytes, this._wr).catch(() => this._forgetSent()).finally(() => { // write error already logged by write()
      this._busy = false;
      if (this._pending) { const p = this._pending; this._pending = null; this._send(p); }
    });
  }

  setErg(watts) {
    watts = Math.max(0, Math.min(2000, Math.round(watts)));
    if (this.mode === 'erg' && this._lastErg === watts) return;
    this.mode = 'erg'; this._lastErg = watts; this._target = watts;
    this._send(this.proto === 'fec' ? fecCmd.setTargetPower(watts) : cmd.setTargetPower(watts));
  }

  setGrade(grade) {
    const g = Math.round(grade * 10000) / 10000; // 0.01 % resolution
    if (this.mode === 'sim' && this._lastGrade === g) return;
    this.mode = 'sim'; this._lastGrade = g; this._target = g;
    this._send(this.proto === 'fec' ? fecCmd.setTrack(g, 0) : cmd.setSim(g, 0, 0, 0)); // crr/cw zeroed: the app models them itself
  }
}
