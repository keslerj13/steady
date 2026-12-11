// Steady — cut a clip out of a chapter file and turn it into an MP3 "soundbyte".
//
// Everything happens on the device; nothing is uploaded. A clip is at most 5 minutes.
// Chapter files can be huge (a whole book is often one .m4b), so we never decode a big
// file whole:
//   • short files (≤ 20 min)  → decode the whole file with Web Audio, then cut the clip
//   • long .mp3               → read only the bytes around the clip and decode those
//   • long .m4a / .m4b        → read the clip's AAC frames from the MP4 sample table and
//                               decode just those with WebCodecs (AudioDecoder)
// The cut audio is mixed to mono and encoded with LAME (lame.min.js, LGPL, loaded only
// when needed). If LAME can't load, the clip comes out as a WAV instead.
(function(){
  'use strict';
  const MAX_CLIP_SEC = 300;            // her cap: 5 minutes
  const WHOLE_DECODE_MAX_SEC = 20 * 60; // above this, never decode a file whole
  const OTHER_MAX_SEC = 45 * 60;       // formats we can't window (ogg/flac/…): last resort limit
  const MARGIN_SEC = 4;                // extra audio decoded either side of a windowed clip

  const u8 = async (blob, a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
  const str4 = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  const yieldUI = () => new Promise(r => setTimeout(r, 0));

  // ---------- format sniffing ----------
  async function sniff(blob){
    const h = await u8(blob, 0, 12);
    if (h.length >= 8 && str4(h, 4) === 'ftyp') return 'mp4';
    if (h.length >= 3 && h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) return 'mp3';   // "ID3"
    if (h.length >= 2 && h[0] === 0xFF && (h[1] & 0xE0) === 0xE0 && (h[1] & 0x06) !== 0) return 'mp3';
    return 'other';
  }

  // ---------- Web Audio decode (whole file or an MP3 byte window) ----------
  async function decodeBytes(buf){
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    // decodeAudioData resamples to the context's rate, so the output is always 44.1 kHz
    const ctx = new OAC(1, 1, 44100);
    return await new Promise((res, rej) => {
      const p = ctx.decodeAudioData(buf, res, rej);
      if (p && p.then) p.then(res, rej);
    });
  }
  function monoOf(ab){
    const n = ab.length, ch = ab.numberOfChannels, out = new Float32Array(n);
    for (let c = 0; c < ch; c++){ const d = ab.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / ch; }
    return out;
  }
  function cut(mono, rate, fromSec, toSec){
    const a = Math.max(0, Math.round(fromSec * rate)), b = Math.min(mono.length, Math.round(toSec * rate));
    return mono.slice(a, Math.max(a, b));
  }

  // ---------- MP3: find the bytes for a time ----------
  const MP3_BR = {   // kbps by [version][layer][index]; version 1 = MPEG1, 2 = MPEG2/2.5
    1: { 3: [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320], 2: [0,32,48,56,64,80,96,112,128,160,192,224,256,320,384], 1: [0,32,64,96,128,160,192,224,256,288,320,352,384,416,448] },
    2: { 3: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160], 2: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160], 1: [0,32,48,56,64,80,96,112,128,144,160,176,192,224,256] }
  };
  const MP3_SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  function mp3Header(b, o){
    if (o + 4 > b.length || b[o] !== 0xFF || (b[o + 1] & 0xE0) !== 0xE0) return null;
    const ver = (b[o + 1] >> 3) & 3, lay = (b[o + 1] >> 1) & 3, bri = (b[o + 2] >> 4) & 15, sri = (b[o + 2] >> 2) & 3, pad = (b[o + 2] >> 1) & 1;
    if (ver === 1 || lay === 0 || bri === 0 || bri === 15 || sri === 3) return null;
    const layer = 4 - lay, v = ver === 3 ? 1 : 2, br = MP3_BR[v][layer][bri] * 1000, sr = MP3_SR[ver][sri];
    const spf = layer === 1 ? 384 : (layer === 3 && v === 2 ? 576 : 1152);
    const len = layer === 1 ? (Math.floor(12 * br / sr) + pad) * 4 : Math.floor(spf / 8 * br / sr) + pad;
    const mono = ((b[o + 3] >> 6) & 3) === 3;
    return { len, sr, spf, v, layer, mono };
  }
  // first offset at or after `from` where two valid frames follow each other
  function findFrame(b, from){
    for (let o = Math.max(0, from); o + 4 <= b.length; o++){
      const h = mp3Header(b, o);
      if (!h || h.len < 24) continue;
      const h2 = mp3Header(b, o + h.len);
      if (h2 && h2.sr === h.sr) return o;
      if (o + h.len + 4 > b.length) return o;   // ran out of data to double-check
    }
    return -1;
  }
  async function mp3Layout(blob){
    const head = await u8(blob, 0, Math.min(blob.size, 256 * 1024));
    let start = 0;
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33){
      start = 10 + ((head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | (head[9] & 127)) + ((head[5] & 0x10) ? 10 : 0);
    }
    // a big ID3 tag (cover art) can run past what we read: then read just after it
    let fb = head, base = 0, from = start;
    if (start + 4096 > head.length){ fb = await u8(blob, start, start + 64 * 1024); base = start; from = 0; }
    const fo = findFrame(fb, from);
    if (fo < 0) return null;
    const audioStart = base + fo, h = mp3Header(fb, fo);
    // Xing/Info header (VBR) carries a 100-point table of contents: % of time → % of bytes
    const side = h.v === 1 ? (h.mono ? 17 : 32) : (h.mono ? 9 : 17);
    const xo = fo + 4 + side;
    let toc = null, streamBytes = blob.size - audioStart, xingLen = 0;
    if (xo + 120 <= fb.length){
      const tag = str4(fb, xo);
      if (tag === 'Xing' || tag === 'Info'){
        xingLen = h.len;                     // that frame is silent: decoders skip it
        const flags = (fb[xo + 4] << 24 | fb[xo + 5] << 16 | fb[xo + 6] << 8 | fb[xo + 7]) >>> 0;
        let p = xo + 8;
        if (flags & 1) p += 4;                                                    // frame count
        if (flags & 2){ const nb = (fb[p] << 24 | fb[p + 1] << 16 | fb[p + 2] << 8 | fb[p + 3]) >>> 0; if (nb > 0 && nb <= streamBytes) streamBytes = nb; p += 4; }
        if (flags & 4 && tag === 'Xing'){ toc = Array.from(fb.subarray(p, p + 100)); }
      }
    }
    return { audioStart, streamBytes, toc, xingLen };
  }
  function mp3ByteFor(L, frac){
    frac = Math.max(0, Math.min(1, frac));
    let f = frac;
    if (L.toc){
      const pct = frac * 100, i = Math.min(99, Math.floor(pct));
      const a = L.toc[i], b = i < 99 ? L.toc[i + 1] : 256;
      f = (a + (b - a) * (pct - i)) / 256;
    }
    return L.audioStart + Math.floor(f * L.streamBytes);
  }
  // Variable-bitrate files: walk the frame headers from the start to find exactly where the
  // window begins (reading the file in 4 MB pieces; only headers are looked at).
  async function mp3Walk(blob, L, w0, w1){
    const CH = 4 * 1048576;
    let pos = L.audioStart + (L.xingLen || 0), t = 0, a = -1, ta = 0, buf = null, bufAt = 0;
    while (pos + 4 <= blob.size){
      if (!buf || pos + 4 > bufAt + buf.length){ bufAt = pos; buf = await u8(blob, pos, Math.min(blob.size, pos + CH)); }
      const h = mp3Header(buf, pos - bufAt);
      if (!h || h.len < 24){                                                  // lost sync: find the next frame
        const f = findFrame(buf, pos - bufAt + 1);
        if (f < 0){ pos = bufAt + buf.length - 3; continue; }
        pos = bufAt + f; continue;
      }
      if (a < 0 && t + h.spf / h.sr > w0){ a = pos; ta = t; }
      if (t >= w1) return { a, b: pos, t0: ta };
      t += h.spf / h.sr; pos += h.len;
    }
    return { a: a < 0 ? L.audioStart : a, b: blob.size, t0: ta };
  }
  async function mp3Window(blob, start, end, dur){
    const L = await mp3Layout(blob);
    if (!L || !dur) throw new Error('this MP3 file’s layout couldn’t be read.');
    const w0 = Math.max(0, start - MARGIN_SEC), w1 = Math.min(dur, end + MARGIN_SEC);
    let a, b, t0;
    if (L.toc){                                // variable bitrate → find the exact frame
      ({ a, b, t0 } = await mp3Walk(blob, L, w0, w1));
      b = Math.min(blob.size, b + 8192);
    } else {                                   // constant bitrate → bytes are proportional to time
      a = mp3ByteFor(L, w0 / dur); b = Math.min(blob.size, mp3ByteFor(L, w1 / dur) + 8192); t0 = null;
    }
    const bytes = await u8(blob, a, b);
    const fo = findFrame(bytes, 0);
    if (fo < 0) throw new Error('no audio found at that point in the file.');
    if (t0 == null) t0 = Math.max(0, (a + fo - L.audioStart) / L.streamBytes * dur);
    const ab = await decodeBytes(bytes.slice(fo).buffer);
    return { mono: cut(monoOf(ab), ab.sampleRate, start - t0, end - t0), rate: ab.sampleRate };
  }

  // ---------- MP4 / M4B: read the clip's AAC frames and decode with WebCodecs ----------
  async function topBoxes(blob){
    const out = []; let o = 0;
    while (o + 8 <= blob.size){
      const h = await u8(blob, o, o + 16);
      let size = (h[0] << 24 | h[1] << 16 | h[2] << 8 | h[3]) >>> 0, hdr = 8;
      const type = str4(h, 4);
      if (size === 1){ size = Number(new DataView(h.buffer).getBigUint64(8)); hdr = 16; }
      else if (size === 0) size = blob.size - o;
      if (size < hdr) break;
      out.push({ type, start: o, size, hdr });
      o += size;
    }
    return out;
  }
  function children(dv, from, to){
    const out = [];
    for (let o = from; o + 8 <= to; ){
      let size = dv.getUint32(o), hdr = 8;
      const type = String.fromCharCode(dv.getUint8(o + 4), dv.getUint8(o + 5), dv.getUint8(o + 6), dv.getUint8(o + 7));
      if (size === 1){ size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
      else if (size === 0) size = to - o;
      if (size < hdr || o + size > to) break;
      out.push({ type, start: o, body: o + hdr, end: o + size });
      o += size;
    }
    return out;
  }
  const kid = (dv, box, type) => children(dv, box.body, box.end).find(c => c.type === type);
  function readDescLen(dv, p){ let len = 0, i = 0, b; do { b = dv.getUint8(p + i); len = (len << 7) | (b & 0x7F); i++; } while ((b & 0x80) && i < 4); return { len, next: p + i }; }
  function parseEsds(dv, box){
    let p = box.body + 4;   // version + flags
    if (dv.getUint8(p) !== 0x03) return null;
    let d = readDescLen(dv, p + 1); p = d.next;
    p += 2; const fl = dv.getUint8(p); p += 1;
    if (fl & 0x80) p += 2;
    if (fl & 0x40) p += 1 + dv.getUint8(p);
    if (fl & 0x20) p += 2;
    if (dv.getUint8(p) !== 0x04) return null;
    d = readDescLen(dv, p + 1); p = d.next;
    const oti = dv.getUint8(p); p += 13;
    if (dv.getUint8(p) !== 0x05) return { oti, asc: null };
    d = readDescLen(dv, p + 1);
    return { oti, asc: new Uint8Array(dv.buffer, dv.byteOffset + d.next, d.len).slice() };
  }
  async function mp4Track(blob){
    const moovBox = (await topBoxes(blob)).find(b => b.type === 'moov');
    if (!moovBox) throw new Error('this file has no table of contents (moov).');
    const buf = await blob.slice(moovBox.start, moovBox.start + moovBox.size).arrayBuffer();
    const dv = new DataView(buf), moov = { body: moovBox.hdr, end: buf.byteLength };
    for (const trak of children(dv, moov.body, moov.end).filter(c => c.type === 'trak')){
      const mdia = kid(dv, trak, 'mdia'); if (!mdia) continue;
      const hdlr = kid(dv, mdia, 'hdlr');
      if (!hdlr || String.fromCharCode(dv.getUint8(hdlr.body + 8), dv.getUint8(hdlr.body + 9), dv.getUint8(hdlr.body + 10), dv.getUint8(hdlr.body + 11)) !== 'soun') continue;
      const mdhd = kid(dv, mdia, 'mdhd');
      const timescale = dv.getUint8(mdhd.body) === 1 ? dv.getUint32(mdhd.body + 20) : dv.getUint32(mdhd.body + 12);
      const stbl = kid(dv, kid(dv, mdia, 'minf'), 'stbl');
      const stsd = kid(dv, stbl, 'stsd');
      const entry = children(dv, stsd.body + 8, stsd.end)[0];
      if (!entry || entry.type !== 'mp4a') throw new Error('this file’s audio isn’t AAC.');
      const channels = dv.getUint16(entry.body + 16), sampleRate = dv.getUint32(entry.body + 24) >>> 16;
      const esdsBox = children(dv, entry.body + 28, entry.end).find(c => c.type === 'esds');
      const esds = esdsBox ? parseEsds(dv, esdsBox) : null;
      if (!esds || !esds.asc || esds.oti !== 0x40) throw new Error('this file’s audio isn’t AAC.');
      const stts = kid(dv, stbl, 'stts'), stsc = kid(dv, stbl, 'stsc'), stsz = kid(dv, stbl, 'stsz');
      const stco = kid(dv, stbl, 'stco') || kid(dv, stbl, 'co64'), is64 = stco.type === 'co64';
      const sttsE = []; for (let i = 0, n = dv.getUint32(stts.body + 4); i < n; i++) sttsE.push([dv.getUint32(stts.body + 8 + i * 8), dv.getUint32(stts.body + 12 + i * 8)]);
      const stscE = []; for (let i = 0, n = dv.getUint32(stsc.body + 4); i < n; i++) stscE.push([dv.getUint32(stsc.body + 8 + i * 12), dv.getUint32(stsc.body + 12 + i * 12)]);
      const fixedSize = dv.getUint32(stsz.body + 4), nSamples = dv.getUint32(stsz.body + 8);
      const sizes = fixedSize ? null : new Uint32Array(nSamples);
      if (sizes) for (let i = 0; i < nSamples; i++) sizes[i] = dv.getUint32(stsz.body + 12 + i * 4);
      const nChunks = dv.getUint32(stco.body + 4), chunkOff = new Float64Array(nChunks);
      for (let i = 0; i < nChunks; i++) chunkOff[i] = is64 ? Number(dv.getBigUint64(stco.body + 8 + i * 8)) : dv.getUint32(stco.body + 8 + i * 4);
      return { timescale, channels, sampleRate, asc: esds.asc, sttsE, stscE, fixedSize, sizes, nSamples, chunkOff };
    }
    throw new Error('no audio track found in this file.');
  }
  // the AAC frames (offset, size, time) that cover [t0, t1] seconds
  function mp4Samples(T, t0, t1){
    const ts0 = t0 * T.timescale, ts1 = t1 * T.timescale;
    let first = -1, last = -1, s = 0, t = 0;
    const times = [];
    for (const [count, delta] of T.sttsE){
      for (let k = 0; k < count; k++, s++, t += delta){
        if (t + delta >= ts0 && t <= ts1){ if (first < 0) first = s; last = s; times.push(t); }
      }
      if (t > ts1) break;
    }
    if (first < 0) return [];
    const out = []; let sample = 0;
    for (let ci = 0; ci < T.chunkOff.length && sample <= last; ci++){
      let per = 0;
      for (let e = T.stscE.length - 1; e >= 0; e--) if (T.stscE[e][0] <= ci + 1){ per = T.stscE[e][1]; break; }
      let off = T.chunkOff[ci];
      for (let k = 0; k < per; k++, sample++){
        const size = T.fixedSize || T.sizes[sample];
        if (sample >= first && sample <= last) out.push({ off, size, time: times[sample - first] / T.timescale });
        off += size;
      }
    }
    return out;
  }
  function audioDataToMono(ad){
    const n = ad.numberOfFrames, ch = ad.numberOfChannels, out = new Float32Array(n), fmt = ad.format || '';
    const planar = fmt.endsWith('-planar');
    if (fmt.startsWith('f32')){
      if (planar){ const tmp = new Float32Array(n); for (let c = 0; c < ch; c++){ ad.copyTo(tmp, { planeIndex: c }); for (let i = 0; i < n; i++) out[i] += tmp[i] / ch; } }
      else { const tmp = new Float32Array(n * ch); ad.copyTo(tmp, { planeIndex: 0 }); for (let i = 0; i < n; i++){ let v = 0; for (let c = 0; c < ch; c++) v += tmp[i * ch + c]; out[i] = v / ch; } }
    } else if (fmt.startsWith('s16')){
      if (planar){ const tmp = new Int16Array(n); for (let c = 0; c < ch; c++){ ad.copyTo(tmp, { planeIndex: c }); for (let i = 0; i < n; i++) out[i] += tmp[i] / 32768 / ch; } }
      else { const tmp = new Int16Array(n * ch); ad.copyTo(tmp, { planeIndex: 0 }); for (let i = 0; i < n; i++){ let v = 0; for (let c = 0; c < ch; c++) v += tmp[i * ch + c]; out[i] = v / 32768 / ch; } }
    } else {   // ask for float planar and hope the browser converts
      const tmp = new Float32Array(n); for (let c = 0; c < ch; c++){ ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' }); for (let i = 0; i < n; i++) out[i] += tmp[i] / ch; }
    }
    return out;
  }
  async function mp4Window(blob, start, end){
    const T = await mp4Track(blob);
    const aot = T.asc[0] >> 3 || 2;
    const cfg = { codec: 'mp4a.40.' + aot, sampleRate: T.sampleRate, numberOfChannels: T.channels || 2, description: T.asc };
    const sup = await AudioDecoder.isConfigSupported(cfg).catch(() => null);
    if (!sup || !sup.supported) throw new Error('this browser can’t decode this file’s audio.');
    const w0 = Math.max(0, start - MARGIN_SEC);
    const samples = mp4Samples(T, w0, end + 1);
    if (!samples.length) throw new Error('no audio found at that point in the file.');
    const lo = samples.reduce((m, s) => Math.min(m, s.off), Infinity), hi = samples.reduce((m, s) => Math.max(m, s.off + s.size), 0);
    const bytes = await u8(blob, lo, hi);
    const pieces = []; let rate = 0, t0 = null, err = null;
    const dec = new AudioDecoder({
      output: ad => { if (t0 == null) t0 = ad.timestamp / 1e6; rate = ad.sampleRate; pieces.push(audioDataToMono(ad)); ad.close(); },
      error: e => { err = e; }
    });
    dec.configure(cfg);
    for (const s of samples){
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.time * 1e6), data: bytes.subarray(s.off - lo, s.off - lo + s.size) }));
      if (dec.decodeQueueSize > 64) await yieldUI();
    }
    await dec.flush(); dec.close();
    if (err) throw err;
    let n = 0; for (const p of pieces) n += p.length;
    const mono = new Float32Array(n); let o = 0; for (const p of pieces){ mono.set(p, o); o += p.length; }
    return { mono: cut(mono, rate, start - (t0 == null ? samples[0].time : t0), end - (t0 == null ? samples[0].time : t0)), rate };
  }

  // ---------- pick a strategy ----------
  async function extract(blob, start, end, dur){
    const kind = await sniff(blob);
    const long = !(dur > 0) || dur > WHOLE_DECODE_MAX_SEC;
    if (long && kind === 'mp4' && typeof AudioDecoder !== 'undefined') return mp4Window(blob, start, end);
    if (long && kind === 'mp3') return mp3Window(blob, start, end, dur);
    if (long && (kind === 'mp4' || dur > OTHER_MAX_SEC || !(dur > 0)))
      throw new Error('this chapter is too long to clip on this device. Updating the browser (iOS 26 or newer) usually fixes it.');
    const ab = await decodeBytes(await blob.arrayBuffer());
    return { mono: cut(monoOf(ab), ab.sampleRate, start, end), rate: ab.sampleRate };
  }

  // ---------- encode ----------
  let lamePromise = null;
  function loadLame(){
    if (window.lamejs && window.lamejs.Mp3Encoder) return Promise.resolve(window.lamejs);
    if (!lamePromise) lamePromise = new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = 'lame.min.js';
      s.onload = () => (window.lamejs && window.lamejs.Mp3Encoder) ? res(window.lamejs) : rej(new Error('MP3 encoder missing'));
      s.onerror = () => { lamePromise = null; rej(new Error('MP3 encoder didn’t load')); };
      document.head.appendChild(s);
    });
    return lamePromise;
  }
  const LAME_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
  function resample(x, from, to){
    if (from === to) return x;
    const n = Math.floor(x.length * to / from), out = new Float32Array(n), r = from / to;
    for (let i = 0; i < n; i++){ const p = i * r, a = Math.floor(p), f = p - a; out[i] = x[a] * (1 - f) + (x[a + 1] !== undefined ? x[a + 1] : x[a]) * f; }
    return out;
  }
  function toInt16(x){ const o = new Int16Array(x.length); for (let i = 0; i < x.length; i++){ const v = Math.max(-1, Math.min(1, x[i])); o[i] = v < 0 ? v * 32768 : v * 32767; } return o; }
  async function encodeMp3(mono, rate, onProgress){
    const lame = await loadLame();
    if (!LAME_RATES.includes(rate)){ mono = resample(mono, rate, 44100); rate = 44100; }
    const pcm = toInt16(mono), enc = new lame.Mp3Encoder(1, rate, rate >= 32000 ? 96 : 64);
    const parts = [], step = 1152 * 48;
    for (let i = 0; i < pcm.length; i += step){
      const b = enc.encodeBuffer(pcm.subarray(i, i + step)); if (b.length) parts.push(b);
      if (onProgress) onProgress(i / pcm.length);
      await yieldUI();
    }
    const f = enc.flush(); if (f.length) parts.push(f);
    return new Blob(parts, { type: 'audio/mpeg' });
  }
  function encodeWav(mono, rate){
    const pcm = toInt16(mono), n = pcm.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const wr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    wr(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); wr(8, 'WAVE'); wr(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); wr(36, 'data'); v.setUint32(40, n * 2, true);
    new Int16Array(buf, 44).set(pcm);
    return new Blob([buf], { type: 'audio/wav' });
  }
  // short fades so the soundbyte doesn't start or stop with a click
  function fade(x, rate){ const n = Math.min(Math.floor(rate * 0.03), x.length >> 1); for (let i = 0; i < n; i++){ const g = i / n; x[i] *= g; x[x.length - 1 - i] *= g; } return x; }

  // Public: make a soundbyte. Returns { blob, ext } where ext is 'mp3' (or 'wav' as a fallback).
  async function makeSoundbyte(blob, startSec, endSec, durSec, onProgress){
    startSec = Math.max(0, startSec);
    endSec = Math.min(endSec, startSec + MAX_CLIP_SEC, durSec > 0 ? durSec : Infinity);
    if (!(endSec > startSec)) throw new Error('the clip has no length.');
    if (onProgress) onProgress(0, 'Reading the audio…');
    const { mono, rate } = await extract(blob, startSec, endSec, durSec);
    if (!mono.length) throw new Error('no audio came out of that part of the file.');
    fade(mono, rate);
    try {
      const mp3 = await encodeMp3(mono, rate, p => onProgress && onProgress(p, 'Making the MP3…'));
      return { blob: mp3, ext: 'mp3' };
    } catch(e){
      return { blob: encodeWav(mono, rate), ext: 'wav' };
    }
  }

  window.steadyClip = { MAX_CLIP_SEC, makeSoundbyte,
    _test: { sniff, mp3Header, findFrame, mp3Layout, mp3ByteFor, mp3Walk, mp4Track, mp4Samples, cut, resample, encodeWav } };
})();
