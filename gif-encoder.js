/*
 * Tiny dependency-free GIF89a encoder, tuned for small emoji GIFs.
 *
 * - One median-cut palette shared by all frames (no palette flicker, one color table).
 * - Inter-frame transparency: pixels that did not change (within `threshold`)
 *   are written as transparent, so webcam noise does not bloat the file.
 * - Dirty-rect cropping: each frame only stores the box that changed;
 *   frames with no change are merged into the previous frame's delay.
 * - Pixels with alpha < 128 are transparent. When a pixel turns transparent again
 *   (a cut-out subject moving), the previous frame is disposed (restore to
 *   background) over a rect covering it, and the rest of that rect is repainted.
 *
 * Usage:
 *   GifEncoder.encode({ width, height, frames: [Uint8ClampedArray RGBA...],
 *                       delays: [centiseconds...], loop: true, maxColors: 256,
 *                       threshold: 10 }) -> Uint8Array
 */
(function (root) {
  'use strict';

  class ByteWriter {
    constructor(size = 1 << 16) { this.buf = new Uint8Array(size); this.len = 0; }
    ensure(n) {
      if (this.len + n <= this.buf.length) return;
      const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    byte(b) { this.ensure(1); this.buf[this.len++] = b; }
    u16(v) { this.byte(v & 255); this.byte((v >> 8) & 255); }
    str(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
    bytes(a) { this.ensure(a.length); this.buf.set(a, this.len); this.len += a.length; }
    result() { return this.buf.slice(0, this.len); }
  }

  // ---- Palette: median cut over pixels sampled from every frame ----------
  function samplePixels(frames, maxSamples) {
    const ppf = frames[0].length / 4;
    const total = ppf * frames.length;
    let stride = Math.max(1, Math.floor(total / maxSamples));
    if (stride > 1 && stride % 2 === 0) stride++; // avoid lining up with image columns
    const out = new Uint8Array(Math.ceil(total / stride) * 3);
    let n = 0;
    for (let p = 0; p < total; p += stride) {
      const px = frames[(p / ppf) | 0];
      const o = (p % ppf) * 4;
      if (px[o + 3] < 128) continue;
      out[n * 3] = px[o]; out[n * 3 + 1] = px[o + 1]; out[n * 3 + 2] = px[o + 2];
      n++;
    }
    return { s: out, n };
  }

  function medianCut(s, n, maxColors) {
    if (n === 0) return [[0, 0, 0]];
    const idx = new Uint32Array(n);
    for (let i = 0; i < n; i++) idx[i] = i;

    const makeBox = (start, end) => {
      const min = [255, 255, 255], max = [0, 0, 0];
      for (let i = start; i < end; i++) {
        const o = idx[i] * 3;
        for (let c = 0; c < 3; c++) {
          const v = s[o + c];
          if (v < min[c]) min[c] = v;
          if (v > max[c]) max[c] = v;
        }
      }
      let ch = 0;
      for (let c = 1; c < 3; c++) if (max[c] - min[c] > max[ch] - min[ch]) ch = c;
      return { start, end, min, max, ch, range: max[ch] - min[ch] };
    };

    const boxes = [makeBox(0, n)];
    const hist = new Uint32Array(256);
    while (boxes.length < maxColors) {
      let best = -1, bestScore = 0;
      for (let b = 0; b < boxes.length; b++) {
        const bx = boxes[b];
        const score = bx.range * (bx.end - bx.start);
        if (bx.range > 0 && score > bestScore) { bestScore = score; best = b; }
      }
      if (best < 0) break;
      const bx = boxes[best];
      const { start, end, ch } = bx;
      hist.fill(0);
      for (let i = start; i < end; i++) hist[s[idx[i] * 3 + ch]]++;
      const half = (end - start) / 2;
      let m = bx.min[ch], cum = 0;
      for (let v = bx.min[ch]; v <= bx.max[ch]; v++) { cum += hist[v]; if (cum >= half) { m = v; break; } }
      if (m >= bx.max[ch]) m = bx.max[ch] - 1; // keep both halves non-empty
      // in-place partition: values <= m first
      let lo = start, hi = end - 1;
      while (lo <= hi) {
        if (s[idx[lo] * 3 + ch] <= m) lo++;
        else { const t = idx[lo]; idx[lo] = idx[hi]; idx[hi] = t; hi--; }
      }
      boxes.splice(best, 1, makeBox(start, lo), makeBox(lo, end));
    }

    return boxes.map(({ start, end }) => {
      let r = 0, g = 0, b = 0;
      for (let i = start; i < end; i++) { const o = idx[i] * 3; r += s[o]; g += s[o + 1]; b += s[o + 2]; }
      const k = end - start;
      return [Math.round(r / k), Math.round(g / k), Math.round(b / k)];
    });
  }

  // ---- LZW (GIF variant), written straight into 255-byte sub-blocks ------
  function writeLZW(out, indices, minCodeSize) {
    out.byte(minCodeSize);
    const clearCode = 1 << minCodeSize, eoiCode = clearCode + 1;
    let codeSize = minCodeSize + 1, nextCode = eoiCode + 1;
    const table = new Map();
    const block = new Uint8Array(255);
    let blen = 0, cur = 0, curBits = 0;

    const flushBlock = () => {
      if (!blen) return;
      out.byte(blen); out.bytes(block.subarray(0, blen)); blen = 0;
    };
    const pushByte = (b) => { block[blen++] = b; if (blen === 255) flushBlock(); };
    const emit = (code) => {
      cur |= code << curBits; curBits += codeSize;
      while (curBits >= 8) { pushByte(cur & 255); cur >>>= 8; curBits -= 8; }
    };

    emit(clearCode);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const code = table.get(key);
      if (code !== undefined) { prefix = code; continue; }
      emit(prefix);
      if (nextCode === 4096) {
        emit(clearCode);
        table.clear(); codeSize = minCodeSize + 1; nextCode = eoiCode + 1;
      } else {
        if (nextCode >= (1 << codeSize)) codeSize++;
        table.set(key, nextCode++);
      }
      prefix = k;
    }
    emit(prefix);
    emit(eoiCode);
    if (curBits > 0) pushByte(cur & 255);
    flushBlock();
    out.byte(0); // block terminator
  }

  function encode({ width: w, height: h, frames, delays, loop = true, maxColors = 256, threshold = 0 }) {
    if (!frames.length) throw new Error('no frames');
    const nColors = Math.max(2, Math.min(255, maxColors - 1)); // one slot reserved for transparency
    const { s, n } = samplePixels(frames, 80000);
    const palette = medianCut(s, n, nColors);
    const transIndex = palette.length;
    let bits = 1;
    while ((1 << bits) < palette.length + 1) bits++;
    const minCodeSize = Math.max(2, bits);

    // nearest-color lookup cached on a 15-bit RGB grid
    const lut = new Int16Array(32768).fill(-1);
    const nearest = (r, g, b) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      let v = lut[key];
      if (v >= 0) return v;
      let best = 0, bestD = Infinity;
      for (let i = 0; i < palette.length; i++) {
        const p = palette[i];
        const dr = p[0] - r, dg = p[1] - g, db = p[2] - b;
        const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
        if (d < bestD) { bestD = d; best = i; }
      }
      lut[key] = best;
      return best;
    };

    const ppf = w * h;
    const shown = new Int16Array(ppf).fill(-1); // palette index currently on screen, -1 = clear
    const tgt = new Int16Array(ppf);             // wanted palette index, -1 = transparent
    const thr2 = threshold * threshold;
    // frames keep a full-size index buffer + rect until the end, because a later
    // frame may need to grow an earlier frame's rect (see "clear" below)
    const out = [];

    for (let f = 0; f < frames.length; f++) {
      const px = frames[f];
      for (let p = 0; p < ppf; p++) {
        const o = p * 4;
        tgt[p] = px[o + 3] < 128 ? -1 : nearest(px[o], px[o + 1], px[o + 2]);
      }
      const delay = Math.max(2, Math.round(delays[Math.min(f, delays.length - 1)]));

      // Pixels that were drawn but must now be transparent (e.g. a cut-out subject
      // moved away) can only be erased by disposing the previous frame
      // ("restore to background"). Grow its rect to cover them, then repaint
      // whatever inside that rect should stay visible.
      let cleared = false;
      if (f > 0) {
        let x0 = w, y0 = h, x1 = -1, y1 = -1;
        for (let p = 0; p < ppf; p++) {
          if (tgt[p] >= 0 || shown[p] < 0) continue;
          const x = p % w, y = (p / w) | 0;
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        if (x1 >= 0) {
          const prev = out[out.length - 1];
          prev.x0 = Math.min(prev.x0, x0); prev.y0 = Math.min(prev.y0, y0);
          prev.x1 = Math.max(prev.x1, x1); prev.y1 = Math.max(prev.y1, y1);
          prev.disposal = 2;
          for (let y = prev.y0; y <= prev.y1; y++) shown.fill(-1, y * w + prev.x0, y * w + prev.x1 + 1);
          cleared = true;
        }
      }

      const ind = new Uint8Array(ppf).fill(transIndex);
      let minX = w, minY = h, maxX = -1, maxY = -1;
      for (let p = 0; p < ppf; p++) {
        const ci = tgt[p];
        if (ci < 0) continue;
        const sh = shown[p];
        if (sh >= 0) {
          if (sh === ci) continue;
          if (thr2 > 0) {
            const o = p * 4, q = palette[sh];
            const dr = q[0] - px[o], dg = q[1] - px[o + 1], db = q[2] - px[o + 2];
            if (dr * dr + dg * dg + db * db <= thr2) continue;
          }
        }
        ind[p] = ci; shown[p] = ci;
        const x = p % w, y = (p / w) | 0;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }

      if (f === 0) { out.push({ ind, x0: 0, y0: 0, x1: w - 1, y1: h - 1, delay, disposal: 1 }); continue; }
      if (maxX < 0) {
        if (!cleared) { out[out.length - 1].delay += delay; continue; } // nothing changed
        minX = maxX = minY = maxY = 0; // still need a (transparent) frame to time the clear
      }
      out.push({ ind, x0: minX, y0: minY, x1: maxX, y1: maxY, delay, disposal: 1 });
    }

    const W = new ByteWriter();
    W.str('GIF89a');
    W.u16(w); W.u16(h);
    W.byte(0x80 | (7 << 4) | (bits - 1)); // global color table, 8-bit color resolution
    W.byte(0); W.byte(0);
    for (let i = 0; i < (1 << bits); i++) {
      const p = palette[i] || [0, 0, 0];
      W.byte(p[0]); W.byte(p[1]); W.byte(p[2]);
    }
    if (loop) {
      W.byte(0x21); W.byte(0xff); W.byte(11); W.str('NETSCAPE2.0');
      W.byte(3); W.byte(1); W.u16(0); W.byte(0); // loop forever
    }
    for (const fr of out) {
      const cw = fr.x1 - fr.x0 + 1, ch = fr.y1 - fr.y0 + 1;
      const sub = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        const row = (fr.y0 + y) * w + fr.x0;
        sub.set(fr.ind.subarray(row, row + cw), y * cw);
      }
      // graphic control extension: disposal (1 = keep, 2 = clear rect) + transparency
      W.byte(0x21); W.byte(0xf9); W.byte(4);
      W.byte((fr.disposal << 2) | 1); W.u16(fr.delay); W.byte(transIndex); W.byte(0);
      W.byte(0x2c); W.u16(fr.x0); W.u16(fr.y0); W.u16(cw); W.u16(ch); W.byte(0);
      writeLZW(W, sub, minCodeSize);
    }
    W.byte(0x3b);
    return W.result();
  }

  const api = { encode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GifEncoder = api;
})(typeof self !== 'undefined' ? self : this);
