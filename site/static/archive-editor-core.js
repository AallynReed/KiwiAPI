/* Trove game archives (index.tfi + archiveN.tfa) and .tmod files, read and
   written entirely in the browser. Format notes live in docs/tfa-tfi-format.md. */
(function (root) {
  'use strict';

  const ARCHIVE_LIMIT = 4 * 1024 * 1024;
  const BLOCK = 32768;
  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: true });
  const pad4 = (n) => (n + 3) & ~3;

  // Trove's FNV-1a variant (trove.dll): every trailing byte is a signed char.
  function fnv(u8) {
    let h = 2166136261;
    const n = u8.length, full = n & ~3;
    if ((u8.byteOffset & 3) === 0) {
      const w = new Uint32Array(u8.buffer, u8.byteOffset, full >> 2);
      for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w[i], 16777619);
    } else {
      for (let i = 0; i < full; i += 4) {
        h = Math.imul(h ^ (u8[i] | u8[i + 1] << 8 | u8[i + 2] << 16 | u8[i + 3] << 24), 16777619);
      }
    }
    const s = (b) => (b << 24) >> 24;
    const r = n & 3;
    if (!r) return h >>> 0;
    let v = s(u8[full]);
    if (r > 1) v = (v << 8) | s(u8[full + 1]);
    if (r > 2) v = (v << 8) | s(u8[full + 2]);
    return Math.imul(h ^ v, 16777619) >>> 0;
  }

  function readLeb(u8, pos) {
    let v = 0, mul = 1;
    for (;;) {
      if (pos >= u8.length) throw new Error('index ends mid-number');
      const b = u8[pos++];
      v += (b & 0x7f) * mul;
      if (!(b & 0x80)) return [v % 4294967296, pos];
      mul *= 128;
      if (mul > 2 ** 63) throw new Error('number too long');
    }
  }

  function pushLeb(out, v) {
    while (v >= 0x80) { out.push((v % 128) | 0x80); v = Math.floor(v / 128); }
    out.push(v);
  }

  function parseTfi(u8) {
    const entries = [];
    let pos = 0;
    while (pos < u8.length) {
      let len;
      [len, pos] = readLeb(u8, pos);
      if (pos + len > u8.length) throw new Error('index ends mid-name');
      const rawName = u8.slice(pos, pos + len);
      pos += len;
      const nul = rawName.indexOf(0);
      const name = dec.decode(nul < 0 ? rawName : rawName.subarray(0, nul)).replace(/\\/g, '/');
      const e = { rawName, name, key: name.toLowerCase() };
      [e.archive, pos] = readLeb(u8, pos);
      [e.offset, pos] = readLeb(u8, pos);
      [e.size, pos] = readLeb(u8, pos);
      [e.hash, pos] = readLeb(u8, pos);
      entries.push(e);
    }
    return entries;
  }

  function writeTfi(entries) {
    const out = [];
    for (const e of entries) {
      const raw = e.rawName || enc.encode(e.name);
      pushLeb(out, raw.length);
      for (let i = 0; i < raw.length; i++) out.push(raw[i]);
      pushLeb(out, e.archive);
      pushLeb(out, e.offset);
      pushLeb(out, e.size);
      pushLeb(out, e.hash);
    }
    return Uint8Array.from(out);
  }

  // archive index -> {index, files, length}: what each archiveN.tfa must hold.
  function expectedArchives(entries) {
    const m = new Map();
    for (const e of entries) {
      let a = m.get(e.archive);
      if (!a) m.set(e.archive, a = { index: e.archive, files: 0, end: 0 });
      a.files++;
      a.end = Math.max(a.end, e.offset + e.size);
    }
    for (const a of m.values()) a.length = pad4(a.end);
    return [...m.values()].sort((x, y) => x.index - y.index);
  }

  async function pump(format, parts) {
    const ds = new DecompressionStream(format);
    const w = ds.writable.getWriter();
    const write = (async () => { for (const p of parts) await w.write(p); await w.close(); })();
    write.catch(() => {});
    const chunks = [];
    let total = 0;
    const r = ds.readable.getReader();
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    await write;
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  // The game writes a sync-flushed zlib stream with no final block or checksum:
  // read it as raw deflate and close it with an empty final block.
  async function inflateTfa(u8) {
    if (u8.length < 2 || (u8[0] & 0x0f) !== 8) throw new Error('not a zlib stream');
    try {
      return await pump('deflate-raw', [u8.subarray(2), new Uint8Array([3, 0])]);
    } catch (_) {
      return await pump('deflate', [u8]);
    }
  }

  // The game's own layout: 78 01, 32 KiB stored blocks, then an empty sync block.
  function deflateTfa(content) {
    const n = content.length;
    const blocks = Math.ceil(n / BLOCK);
    const out = new Uint8Array(2 + blocks * 5 + n + 5);
    out[0] = 0x78; out[1] = 0x01;
    let o = 2;
    for (let i = 0; i < n; i += BLOCK) {
      const len = Math.min(BLOCK, n - i);
      out[o] = 0; out[o + 1] = len & 255; out[o + 2] = len >> 8;
      out[o + 3] = ~len & 255; out[o + 4] = (~len >> 8) & 255;
      out.set(content.subarray(i, i + len), o + 5);
      o += 5 + len;
    }
    out.set([0, 0, 0, 0xff, 0xff], o);
    return out;
  }

  // The game's packing rule, reproduced on every archive in the live client:
  // files in order, each start 4-byte aligned, a new archive whenever the next
  // file would end past 4 MiB, and a file bigger than that alone in its own.
  function pack(sizes, firstIndex = 0, limit = ARCHIVE_LIMIT) {
    const out = [];
    let a = firstIndex, pos = 0;
    for (const size of sizes) {
      let start = pad4(pos);
      if (pos > 0 && start + size > limit) { a++; start = 0; }
      out.push({ archive: a, offset: start });
      pos = start + size;
    }
    return out;
  }

  function buildContent(files) {
    let end = 0;
    for (const f of files) end = Math.max(end, f.offset + f.bytes.length);
    const out = new Uint8Array(pad4(end));
    for (const f of files) out.set(f.bytes, f.offset);
    return out;
  }

  // --- .tmod / .tpack ------------------------------------------------------

  function charSpan(u8, pos, chars) {
    let end = pos;
    for (let i = 0; i < chars; i++) {
      const b = u8[end];
      if (b === undefined) return -1;
      end += b < 0x80 ? 1 : (b >= 0xc2 && b <= 0xdf) ? 2 : (b >= 0xe0 && b <= 0xef) ? 3 : (b >= 0xf0 && b <= 0xf4) ? 4 : NaN;
      if (Number.isNaN(end)) return -1;
    }
    return end <= u8.length ? end - pos : -1;
  }

  function tmodHeader(u8, headerSize, propCount, chars) {
    let pos = 12;
    const str = (declared) => {
      const span = chars ? charSpan(u8, pos, declared) : declared;
      if (span < 0 || pos + span > u8.length) throw new Error('bad string');
      const s = dec.decode(u8.subarray(pos, pos + span));
      pos += span;
      return s;
    };
    const props = {};
    for (let i = 0; i < propCount; i++) {
      let n;
      [n, pos] = readLeb(u8, pos);
      const k = str(n);
      [n, pos] = readLeb(u8, pos);
      props[k] = str(n);
    }
    const entries = [];
    while (pos < headerSize) {
      const n = u8[pos++];
      const e = { path: str(n) };
      [e.index, pos] = readLeb(u8, pos);
      [e.offset, pos] = readLeb(u8, pos);
      [e.size, pos] = readLeb(u8, pos);
      [e.checksum, pos] = readLeb(u8, pos);
      entries.push(e);
    }
    if (pos !== headerSize) throw new Error('file table does not end on the header size');
    return { props, entries };
  }

  function deframe(u8) {
    const buf = u8.subarray(7, Math.max(7, u8.length - 5));
    const parts = [];
    let pos = 0;
    for (let i = 0; i < Math.floor(buf.length / (BLOCK + 5)); i++) {
      parts.push(buf.subarray(pos, pos + BLOCK));
      pos += BLOCK + 5;
    }
    parts.push(buf.subarray(Math.min(pos, buf.length)));
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }

  function streamFits(stream, entries) {
    let checked = 0;
    for (const e of entries) {
      if (!e.size) continue;
      if (e.offset + e.size > stream.length || fnv(stream.subarray(e.offset, e.offset + e.size)) !== e.checksum) return false;
      if (++checked >= 4) break;
    }
    return true;
  }

  async function parseTmod(u8) {
    if (u8.length < 12) throw new Error('too short to be a mod');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const headerSize = Number(dv.getBigUint64(0, true));
    const version = dv.getUint16(8, true);
    const propCount = dv.getUint16(10, true);
    if (headerSize < 12 || headerSize > u8.length) throw new Error('not a .tmod file');
    let head;
    try { head = tmodHeader(u8, headerSize, propCount, false); } catch (_) { head = tmodHeader(u8, headerSize, propCount, true); }
    const body = u8.subarray(headerSize);
    const tries = [
      () => pump('deflate', [body]),
      () => pump('deflate-raw', [body.subarray(2), new Uint8Array([3, 0])]),
      () => deframe(body),
    ];
    let stream = null;
    for (const t of tries) {
      try {
        const s = await t();
        if (streamFits(s, head.entries)) { stream = s; break; }
        if (!stream) stream = s;
      } catch (_) { /* next */ }
    }
    if (!stream) throw new Error('could not unpack the mod\'s files');
    const files = head.entries.map((e) => ({
      path: e.path,
      bytes: stream.slice(Math.min(e.offset, stream.length), Math.min(e.offset + e.size, stream.length)),
    }));
    return { version, props: head.props, files };
  }

  // --- zip (stored) --------------------------------------------------------

  const CRC = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC[i] = c >>> 0;
  }
  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // Store-only zip; `add` takes the bytes, `blob` finishes it.
  function zipWriter() {
    const parts = [], central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    return {
      add(name, bytes) {
        const nm = enc.encode(name);
        const crc = crc32(bytes);
        const h = new DataView(new ArrayBuffer(30));
        h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
        h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true);
        h.setUint32(14, crc, true); h.setUint32(18, bytes.length, true); h.setUint32(22, bytes.length, true);
        h.setUint16(26, nm.length, true);
        parts.push(h.buffer, nm, bytes);
        const c = new DataView(new ArrayBuffer(46));
        c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
        c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true);
        c.setUint32(16, crc, true); c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true);
        c.setUint16(28, nm.length, true); c.setUint32(42, offset, true);
        central.push(c.buffer, nm);
        offset += 30 + nm.length + bytes.length;
      },
      blob() {
        const size = central.reduce((s, p) => s + p.byteLength, 0);
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true);
        e.setUint16(8, central.length / 2, true); e.setUint16(10, central.length / 2, true);
        e.setUint32(12, size, true); e.setUint32(16, offset, true);
        return new Blob([...parts, ...central, e.buffer], { type: 'application/zip' });
      },
    };
  }

  const api = {
    ARCHIVE_LIMIT, fnv, parseTfi, writeTfi, expectedArchives, inflateTfa, deflateTfa,
    pack, buildContent, parseTmod, zipWriter, crc32, pad4,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TroveArchive = api;
})(typeof window !== 'undefined' ? window : globalThis);
