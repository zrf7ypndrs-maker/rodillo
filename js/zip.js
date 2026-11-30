// @ts-check
// A small zip writer for Export my data (launch session 6). Pure: entries in, the .zip file's bytes out, no packages.
// Each entry is stored as is, or deflated when the caller passes the deflate-raw bytes (the browser makes them with
// CompressionStream, see `deflateRaw`). Zip 2.0, no zip64: fine below 4 GB and 65,535 files (a rider's export is
// tens of MB). Times are the export's own (local, 2-second steps, as zip keeps them). Tested in test/account.mjs.

const enc = new TextEncoder();

/** CRC-32 table (IEEE, the one zip uses). */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** @param {Uint8Array} bytes */
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A date as zip's DOS time and date words. @param {Date} d */
export function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/**
 * @typedef {object} ZipEntry
 * @property {string} name       path inside the zip, '/' between folders
 * @property {Uint8Array | string} data  the file (a string is written as UTF-8)
 * @property {Uint8Array} [deflated]  the same file as raw deflate; used when it is smaller
 */

/**
 * The zip file for these entries.
 * @param {ZipEntry[]} entries @param {Date} [at] the time every file gets
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function zip(entries, at = new Date()) {
  const { time, date } = dosTime(at);
  const names = new Set();
  /** @type {{ name: Uint8Array, crc: number, size: number, stored: Uint8Array, method: number, offset: number }[]} */
  const files = [];
  let offset = 0;
  for (const e of entries) {
    if (!e.name || names.has(e.name) || e.name.startsWith('/') || e.name.split('/').includes('..')) throw new Error(`zip: bad or repeated name ${e.name}`);
    names.add(e.name);
    const raw = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    const useDeflate = !!e.deflated && e.deflated.length < raw.length;
    const f = { name: enc.encode(e.name), crc: crc32(raw), size: raw.length, stored: useDeflate ? e.deflated : raw, method: useDeflate ? 8 : 0, offset };
    files.push(f);
    offset += 30 + f.name.length + f.stored.length;
  }
  const central = files.reduce((n, f) => n + 46 + f.name.length, 0);
  const out = new Uint8Array(offset + central + 22);
  const v = new DataView(out.buffer);
  let p = 0;
  const u16 = (x) => { v.setUint16(p, x, true); p += 2; };
  const u32 = (x) => { v.setUint32(p, x >>> 0, true); p += 4; };
  const bytes = (b) => { out.set(b, p); p += b.length; };
  // flag 0x0800: names are UTF-8
  for (const f of files) {
    u32(0x04034b50); u16(20); u16(0x0800); u16(f.method); u16(time); u16(date);
    u32(f.crc); u32(f.stored.length); u32(f.size); u16(f.name.length); u16(0);
    bytes(f.name); bytes(f.stored);
  }
  const cdStart = p;
  for (const f of files) {
    u32(0x02014b50); u16(20); u16(20); u16(0x0800); u16(f.method); u16(time); u16(date);
    u32(f.crc); u32(f.stored.length); u32(f.size); u16(f.name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(f.offset);
    bytes(f.name);
  }
  const cdSize = p - cdStart;
  u32(0x06054b50); u16(0); u16(0); u16(files.length); u16(files.length); u32(cdSize); u32(cdStart); u16(0);
  return out;
}

/**
 * Raw deflate with the platform's CompressionStream (browsers, Node 18+), or null where it isn't there (the file is
 * then stored). Not pure: kept here so the zip's callers make one call.
 * @param {Uint8Array | string} data
 * @returns {Promise<Uint8Array | null>}
 */
export async function deflateRaw(data) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const raw = typeof data === 'string' ? enc.encode(data) : data;
    const stream = new Blob([/** @type {BlobPart} */ (raw)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch { return null; }
}
