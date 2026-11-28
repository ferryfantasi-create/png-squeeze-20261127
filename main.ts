// png-squeeze-01-run-20261127: a lossless PNG re-encoder that squeezes
// 1280x720 screenshots as small as it can.
//
// Idea, in short: the house baseline writes every screenshot as RGBA with
// one Paeth filter throughout, so it pays four bytes a pixel even for flat
// or grey pictures. This program instead picks, per screenshot, the
// cheapest exact form (palette when there are at most 256 colours, grey /
// grey+alpha when every pixel is grey, RGB when opaque, RGBA otherwise,
// with a tRNS key when a single transparent value can stand in for the
// alpha channel), then picks each row's filter by what actually compresses
// best: fixed filters, the minimum-sum heuristic, the fewest-distinct-pairs
// heuristic, and brute force (each filter tried through zlib with the 32 KiB
// written before it as dictionary). Candidates are screened with zlib level
// 6 and the winner is re-compressed at level 9 under a couple of
// strategies, keeping the smallest stream. Everything is a fixed amount of
// work: no clock, no randomness, no network, so two runs write identical
// bytes. Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- PNG bits

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ------------------------------------------------------------ PNG decoding

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

// Undo one filtered row (filter byte f) into out, given the row above it.
function unfilterRow(f, row, prev, bpp, out) {
  const n = row.length;
  if (f === 0) {
    out.set(row);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (prev ? prev[i] : 0)) & 0xff;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (row[i] + paeth(left, up, upLeft)) & 0xff;
    }
  }
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Decode a PNG file's bytes to RGBA (width, height, Uint8Array).
function decodePng(bytes) {
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, 13);
      width = v.getUint32(0);
      height = v.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    at += 12 + len;
  }
  const total = idat.reduce((a, c) => a + c.length, 0);
  const stream = new Uint8Array(total);
  let o = 0;
  for (const c of idat) {
    stream.set(c, o);
    o += c.length;
  }
  const raw = inflateSync(stream);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let prev = null;
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(f, src, prev, ch, row);
    prev = row.slice();
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(row, dst);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        rgba[dst + x * 4] = row[s];
        rgba[dst + x * 4 + 1] = row[s + 1];
        rgba[dst + x * 4 + 2] = row[s + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = row[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = row[s];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = row[s + 1];
      }
    } else {
      // Palette: expand through PLTE / tRNS.
      for (let x = 0; x < width; x++) {
        const i = row[x];
        rgba[dst + x * 4] = plte[i * 3];
        rgba[dst + x * 4 + 1] = plte[i * 3 + 1];
        rgba[dst + x * 4 + 2] = plte[i * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && i < trns.length ? trns[i] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------ PNG filtering

// Filter one row (filter type t) into out (stride bytes, no filter byte).
// Returns the signed sum of the filtered bytes (the PNG spec's heuristic).
function filterRow(t, cur, prev, bpp, out) {
  const n = cur.length;
  let sum = 0;
  if (t === 0) {
    for (let i = 0; i < n; i++) {
      const v = cur[i];
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (t === 1) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (t === 2) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (t === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const v = (cur[i] - ((left + up) >> 1)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      const v = (cur[i] - paeth(left, up, upLeft)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  }
  return sum;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ------------------------------------------------------------ image analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`
// ('count' = most used first, 'luminance' = darkest first).
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The exact forms an image can take: palette forms first, then the channel
// form (grey / grey+alpha / RGB / RGBA, with a tRNS key when one exists).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ------------------------------------------------------------ filter search

const BRUTE_CONTEXT = 32768;
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// Build the filtered data for every filter choice a form is tried with.
// Each choice gets its own raw buffer (rows behind filter bytes). The five
// trial filters are computed once per row and shared: a fixed choice takes
// its trial, 'minsum' takes the smallest signed sum, 'pairs' the fewest
// distinct pairs, 'brute' the filter whose row compresses smallest with the
// 32 KiB written before it as dictionary.
function filteredAll(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const raws = new Map(choices.map((c) => [c, new Uint8Array(size)]));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const trialData = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const wantBrute = choices.includes('brute');
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const sums = [0, 0, 0, 0, 0];
    for (let t = 0; t < 5; t++) {
      sums[t] = filterRow(t, cur, prev, bpp, trialData[t]);
      trial[t][0] = t;
      trial[t].set(trialData[t], 1);
    }
    let minsum = 0;
    let pairBest = 0;
    let pairBestCost = Infinity;
    if (choices.includes('minsum') || choices.includes('pairs')) {
      for (let t = 0; t < 5; t++) if (sums[t] < sums[minsum]) minsum = t;
    }
    if (choices.includes('pairs')) {
      for (let t = 0; t < 5; t++) {
        const c = pairsOf(trialData[t], seen, ++stamp);
        if (c < pairBestCost) {
          pairBestCost = c;
          pairBest = t;
        }
      }
    }
    let brute = 0;
    if (wantBrute) {
      let bestLen = Infinity;
      for (let t = 0; t < 5; t++) {
        const dict = raws.get('brute').subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        const len = deflateSync(trial[t], dict.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: dict }).length;
        if (len < bestLen) {
          bestLen = len;
          brute = t;
        }
      }
    }
    for (const c of choices) {
      const raw = raws.get(c);
      if (typeof c === 'number') raw.set(trial[c], at);
      else if (c === 'minsum') raw.set(trial[minsum], at);
      else if (c === 'pairs') raw.set(trial[pairBest], at);
      else raw.set(trial[brute], at);
    }
  }
  return raws;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form and filter choice at zlib level 6; return the winner
// (smallest total file bytes: zlib stream + PLTE/tRNS chunks).
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const raws = filteredAll(form.samples, width, height, form.bpp, form.filters);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = raws.get(choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best;
}

// zopfli-lite: a small optimal-parsing deflate (my own implementation).
// One match-finding pass (hash chains), two dynamic-programming parses per
// block (first with fixed-Huffman costs, then with the real Huffman costs
// of the first parse), one Huffman build, emitted as dynamic blocks.
// Pure JS, deterministic, no clock, no randomness.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// Precomputed: length code for every length, and the candidate lengths to
// try in the DP for a match whose longest length is L (the minimum and
// maximum of every length-code range up to L, plus L itself).
const LEN_CODE = new Uint8Array(259);
for (let l = 0; l <= 258; l++) LEN_CODE[l] = lenCodeOf(l);
const CAND = Array.from({ length: 259 }, (_, L) => {
  if (L < 3) return [];
  const out = [];
  let prevCode = -1;
  for (let l = 3; l <= L; l++) {
    const c = LEN_CODE[l];
    const isMax = l === Math.min(L, LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1);
    if (c === prevCode && l !== L && !isMax) continue;
    prevCode = c;
    out.push(l);
  }
  return out;
});

// Fixed Huffman lengths (RFC 1951) for the first cost model.
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// ---- match finding: longest and nearest matches per position, via hash
// chains. A shorter match at a much smaller distance is often cheaper
// than the longest match far away (a distance code costs far more bits
// than a length code), so both are kept: the DP tries each option.
// Returns lenArr/distArr (longest) and nearLen/nearDist (nearest match
// with length >= 3, if it differs from the longest).
function findMatches(data) {
  const n = data.length;
  const lenArr = new Uint16Array(n);
  const distArr = new Uint16Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint16Array(n);
  const near16Len = new Uint16Array(n);
  const near16Dist = new Uint16Array(n);
  const near64Len = new Uint16Array(n);
  const near64Dist = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const CHAIN = 256;
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
      let cand = head[h];
      let best = 0, bestDist = 0, walked = 0;
      let nLen = 0, nDist = 0;
      let n16Len = 0, n16Dist = 0, n64Len = 0, n64Dist = 0;
      const maxLen = Math.min(258, n - i);
      while (cand >= 0 && walked < CHAIN) {
        const dist = i - cand;
        if (dist > 32768) break;
        walked++;
        // The nearest few candidates are measured fully: they give the
        // short-distance options (nearest match, and the nearest match of
        // at least 16 / 64 bytes) that a long far match cannot replace.
        if (walked <= 8) {
          let l = 0;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (nLen === 0 && l >= 3) { nLen = l; nDist = dist; }
          if (n16Len === 0 && l >= 16) { n16Len = l; n16Dist = dist; }
          if (n64Len === 0 && l >= 64) { n64Len = l; n64Dist = dist; }
          if (l > best) { best = l; bestDist = dist; if (l >= 128) { cand = prev[cand]; break; } }
          cand = prev[cand];
          continue;
        }
        if (best > 0 && data[cand + best] !== data[i + best]) { cand = prev[cand]; continue; }
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l; bestDist = dist;
          if (l >= 128) break;
        }
        cand = prev[cand];
      }
      if (best >= 3) { lenArr[i] = best; distArr[i] = bestDist; }
      if (nLen >= 3 && (nLen !== best || nDist !== bestDist)) { nearLen[i] = nLen; nearDist[i] = nDist; }
      if (n16Len >= 3 && (n16Len !== best || n16Dist !== bestDist) && (n16Len !== nLen || n16Dist !== nDist)) { near16Len[i] = n16Len; near16Dist[i] = n16Dist; }
      if (n64Len >= 3 && (n64Len !== best || n64Dist !== bestDist) && (n64Len !== nLen || n64Dist !== nDist) && (n64Len !== n16Len || n64Dist !== n16Dist)) { near64Len[i] = n64Len; near64Dist[i] = n64Dist; }
      prev[i] = head[h];
      head[h] = i;
    } else {
      prev[i] = -1;
    }
  }
  return { lenArr, distArr, nearLen, nearDist, near16Len, near16Dist, near64Len, near64Dist };
}

// ---- Huffman lengths from frequencies (zlib-style, length-limited to 15).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return len;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { len[i] = 1; break; }
    return len;
  }
  const heap = [];
  const nodes = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) { nodes.push({ f: freq[i], sym: i, left: -1, right: -1 }); heap.push(nodes.length - 1); }
  const cmp = (a, b) => nodes[a].f - nodes[b].f || a - b;
  heap.sort(cmp);
  const pop = () => heap.shift();
  const push = (x) => { heap.push(x); heap.sort(cmp); };
  while (heap.length > 1) {
    const a = pop(), b = pop();
    nodes.push({ f: nodes[a].f + nodes[b].f, sym: -1, left: a, right: b });
    push(nodes.length - 1);
  }
  const root = heap[0];
  const stack = [[root, 0]];
  while (stack.length) {
    const [nd, d] = stack.pop();
    if (nodes[nd].sym >= 0) len[nodes[nd].sym] = d;
    else { stack.push([nodes[nd].left, d + 1]); stack.push([nodes[nd].right, d + 1]); }
  }
  let overflow = 0;
  for (let i = 0; i < n; i++) if (len[i] > maxBits) { overflow++; len[i] = maxBits; }
  if (overflow > 0) {
    const blCount = new Int32Array(maxBits + 1);
    for (let i = 0; i < n; i++) if (len[i] > 0) blCount[len[i]]++;
    blCount[maxBits] -= overflow;
    let m = maxBits - 1;
    while (overflow > 0) {
      while (blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    const order = [...Array(n).keys()].filter((i) => freq[i] > 0).sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let j = 0; j < blCount[bits]; j++) len[order[k++]] = bits;
    }
  }
  for (let i = 0; i < n; i++) if (freq[i] > 0 && len[i] === 0) len[i] = 1;
  return len;
}

// Canonical Huffman codes from lengths (bit-reversed for LSB-first writing).
function huffmanCodes(lengths) {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l !== 0) {
      codes[i] = nextCode[l]++;
      let c = codes[i], r = 0;
      for (let b = 0; b < l; b++) { r = (r << 1) | (c & 1); c >>= 1; }
      codes[i] = r;
    }
  }
  return codes;
}

// ---- bit writer
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result() { return new Uint8Array(this.bytes); }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildLengths(ops) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (const op of ops) {
    if (op.lit !== undefined) litFreq[op.lit]++;
    else { litFreq[257 + lenCodeOf(op.len)]++; distFreq[distCodeOf(op.dist)]++; }
  }
  litFreq[256]++;
  if (distFreq.every((v) => v === 0)) distFreq[0] = 1;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  return { litLen, distLen };
}

// Emit one dynamic-Huffman deflate block for ops. ops: {lit} | {len, dist}.
function emitBlock(w, ops, isLast, lengths) {
  const { litLen, distLen } = lengths;
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const litCodes = huffmanCodes(litLen);
  const distCodes = huffmanCodes(distLen);
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const clItems = [];
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      if (v === 0) {
        let run = 0;
        while (i + run < seq.length && seq[i + run] === 0 && run < 138) run++;
        if (run >= 11) { const take = Math.min(run, 138); clItems.push([18, take - 11]); i += take; }
        else if (run >= 3) { const take = Math.min(run, 10); clItems.push([17, take - 3]); i += take; }
        else { for (let k = 0; k < run; k++) clItems.push([0, 0]); i += run; }
      } else {
        clItems.push([v, 0]); i++;
        let run = 0;
        while (i + run < seq.length && seq[i + run] === v && run < 6) run++;
        if (run >= 3) { clItems.push([16, run - 3]); i += run; }
      }
    }
  }
  const clFreq = new Int32Array(19);
  for (const [s] of clItems) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  for (const [s] of clItems) if (clLen[s] === 0) clLen[s] = 1;
  const clCodes = huffmanCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
  for (const [s, extra] of clItems) {
    w.write(clCodes[s], clLen[s]);
    if (s === 16) w.write(extra, 2);
    else if (s === 17) w.write(extra, 3);
    else if (s === 18) w.write(extra, 7);
  }
  for (const op of ops) {
    if (op.lit !== undefined) {
      w.write(litCodes[op.lit], litLen[op.lit]);
    } else {
      const lc = lenCodeOf(op.len);
      w.write(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) w.write(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(op.dist);
      w.write(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.write(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.write(litCodes[256], litLen[256]);
}

// Cost tables (bits) for one DP pass, from literal/length/distance lengths.
// A symbol the previous pass never used has length 0 in its table; it is
// NOT free, it just has no code yet, so it is priced at its fixed-Huffman
// length instead (otherwise the DP would spam "free" literals).
function costTables(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : FIXED_LITLEN[i];
  const lenCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) lenCost[c] = (litLen[257 + c] > 0 ? litLen[257 + c] : FIXED_LITLEN[257 + c]) + LEN_EXTRA[c];
  const distCost = new Float64Array(30);
  for (let c = 0; c < 30; c++) distCost[c] = (distLen[c] > 0 ? distLen[c] : 5) + DIST_EXTRA[c];
  return { litCost, lenCost, distCost };
}

// Parse one block [start, end) by dynamic programming; returns ops.
function parseBlock(data, start, end, matches, tables) {
  const { lenArr, distArr, nearLen, nearDist, near16Len, near16Dist, near64Len, near64Dist } = matches;
  const m = end - start;
  const cost = new Float64Array(m + 1).fill(Infinity);
  const choice = new Int32Array(m + 1); // 0 = literal, else match length
  const choiceDist = new Uint16Array(m + 1);
  cost[0] = 0;
  const { litCost, lenCost, distCost } = tables;
  for (let j = 0; j < m; j++) {
    const cj = cost[j];
    if (cj === Infinity) continue;
    const i = start + j;
    const lc = cj + litCost[data[i]];
    if (lc < cost[j + 1]) { cost[j + 1] = lc; choice[j + 1] = 0; }
    // Try each match option (longest, nearest, nearest >=16, nearest >=64).
    for (let o = 0; o < 4; o++) {
      const L = o === 0 ? lenArr[i] : o === 1 ? nearLen[i] : o === 2 ? near16Len[i] : near64Len[i];
      if (L < 3) continue;
      const d = o === 0 ? distArr[i] : o === 1 ? nearDist[i] : o === 2 ? near16Dist[i] : near64Dist[i];
      const dc = distCost[distCodeOf(d)];
      const candLens = CAND[L];
      for (let k = 0; k < candLens.length; k++) {
        const l = candLens[k];
        if (j + l > m) break;
        const mc = cj + lenCost[LEN_CODE[l]] + dc;
        if (mc < cost[j + l]) { cost[j + l] = mc; choice[j + l] = l; choiceDist[j + l] = d; }
      }
    }
  }
  const ops = [];
  let j = m;
  while (j > 0) {
    const l = choice[j];
    if (l === 0) { ops.push({ lit: data[start + j - 1] }); j--; }
    else { ops.push({ len: l, dist: choiceDist[j] }); j -= l; }
  }
  ops.reverse();
  return ops;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Compress `data` (Uint8Array) to a zlib stream. `blockSize` bytes per
// dynamic-Huffman block.
function zlite(data, blockSize = 131072) {
  const matches = findMatches(data);
  const w = new BitWriter();
  const n = data.length;
  const iters = 2;
  for (let start = 0; start < n; start += blockSize) {
    const end = Math.min(n, start + blockSize);
    // Pass 1 parses with fixed-Huffman costs; each later pass re-parses
    // with the real Huffman costs of the previous pass's parse, so the
    // costs converge on the parse's own statistics (like zopfli's
    // iterations). The last pass's ops are emitted.
    let ops = parseBlock(data, start, end, matches, costTables(FIXED_LITLEN, FIXED_DIST));
    let lengths = buildLengths(ops);
    for (let k = 1; k < iters; k++) {
      ops = parseBlock(data, start, end, matches, costTables(lengths.litLen, lengths.distLen));
      lengths = buildLengths(ops);
    }
    emitBlock(w, ops, end === n, lengths);
  }
  w.align();
  const deflate = w.result();
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflate, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}




// The winner's filtered data, compressed as small as possible: the
// optimal-parsing deflate below (zlite) usually wins, but zlib level 9
// under a few strategies is kept as a challenger and the smallest stream
// wins. Deterministic: a fixed amount of work, no clock, no randomness.
function finalZlib(data) {
  let best = zlite(data);
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  ]) {
    const z = deflateSync(data, opts);
    if (z.length < best.length) best = z;
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------- entry

function encodeImage(bytes) {
  const { rgba, width, height } = decodePng(new Uint8Array(bytes));
  const { form, data } = screen(rgba, width, height);
  return pngOfForm(width, height, form, finalZlib(data));
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(readFileSync(join(I, id, 'image.png'))));
}
