// @ts-check
// Tacx "FE-C over BLE": the ANT+ FE-C trainer messages sent over a Bluetooth service instead of ANT+. Older Tacx
// trainers (NEO 2T and others) control ERG and slope only this way; they don't offer FTMS. Each message is one ANT
// frame: sync 0xA4, length 9, message id, channel 5, an 8-byte data page, then the checksum (XOR of every byte before it).
// Pages used: 0x31 target power (0.25 W), 0x32 wind resistance, 0x33 track resistance (grade in 0.01 %, offset +200 %).
// Coming back: 0x10 general FE data (speed), 0x19 specific trainer data (power, cadence), 0x47 command status.

export const FEC_SERVICE = '6e40fec1-b5a3-f393-e0a9-e50e24dcca9e';
export const FEC_RX = '6e40fec2-b5a3-f393-e0a9-e50e24dcca9e'; // trainer -> app (notify)
export const FEC_TX = '6e40fec3-b5a3-f393-e0a9-e50e24dcca9e'; // app -> trainer (write)

const SYNC = 0xa4;
const ACK_DATA = 0x4f; // acknowledged data: what an app sends
const CHANNEL = 0x05;

/** One ANT frame around an 8-byte data page. */
export function fecFrame(page) {
  const b = [SYNC, 0x09, ACK_DATA, CHANNEL, ...page];
  b.push(b.reduce((x, y) => x ^ y, 0));
  return new Uint8Array(b);
}

export const fecCmd = {
  /** ERG: page 0x31, target in 0.25 W. */
  setTargetPower: (w) => {
    const q = Math.max(0, Math.min(65535, Math.round(w * 4)));
    return fecFrame([0x31, 0xff, 0xff, 0xff, 0xff, 0xff, q & 0xff, q >> 8]);
  },
  /** Slope: page 0x33, grade fraction to 0.01 % units offset by +200 %, crr in 5e-5 units (0 = none). */
  setTrack: (grade, crr = 0) => {
    const g = Math.max(0, Math.min(40000, Math.round((grade * 100 + 200) * 100)));
    const c = Math.max(0, Math.min(254, Math.round(crr / 5e-5)));
    return fecFrame([0x33, 0xff, 0xff, 0xff, 0xff, g & 0xff, g >> 8, c]);
  },
  /** Page 0x32: wind coefficient (kg/m, 0.01 units), wind (km/h, offset +127), drafting factor (0.01 units). */
  setWind: (cw = 0, windKmh = 0, draft = 1) => fecFrame([
    0x32, 0xff, 0xff, 0xff, 0xff,
    Math.max(0, Math.min(186, Math.round(cw * 100))),
    Math.max(0, Math.min(254, Math.round(windKmh + 127))),
    Math.max(0, Math.min(100, Math.round(draft * 100))),
  ]),
};

/**
 * Parse one frame from the trainer. Returns only the fields present: { power, cadence } from page 0x19,
 * { speedKmh } from page 0x10, { status: [command, result] } from page 0x47; null for anything else.
 */
export function parseFec(dv) {
  if (dv.byteLength < 12 || dv.getUint8(0) !== SYNC) return null;
  const p = (i) => dv.getUint8(4 + i);
  const page = p(0);
  if (page === 0x19) {
    const r = {};
    if (p(2) !== 0xff) r.cadence = p(2);
    const w = p(5) | ((p(6) & 0x0f) << 8);
    if (w !== 0xfff) r.power = w;
    return r;
  }
  if (page === 0x10) {
    const raw = p(4) | (p(5) << 8);
    return raw === 0xffff ? {} : { speedKmh: Math.round(raw * 0.0036 * 100) / 100 };
  }
  if (page === 0x47) return { status: [p(1), p(3)] };
  return null;
}
