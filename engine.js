/*
 * Photo to laser dots. No DOM and no dependencies, so the same code runs in the
 * page, in a worker (which is built from this function's source) and in Node.
 *
 * Images move through as flat arrays, row by row:
 *   lightness  0 black .. 1 white, spaced the way eyes see it (CIE L* / 100)
 *   coverage   0 blank .. 1 fully burned, share of the surface that is marked
 *   fired      1 where the laser fires, 0 where it does not
 */
function createEngine() {
  'use strict';

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const toL = (y) => (y > 216 / 24389 ? 1.16 * Math.cbrt(y) - 0.16 : (y * 24389) / 2700);
  const toY = (l) => (l > 0.08 ? ((l + 0.16) / 1.16) ** 3 : (l * 2700) / 24389);

  /* Lightness of the bare surface and of a mark. Only the ratio matters: it decides
   * how much burning a mid tone needs. */
  const SURFACE = { dark: { bare: 0.8, mark: 0.3 }, light: { bare: 0.25, mark: 0.65 } };

  const dotSize = (widthMm, heightMm, dpi) => ({
    w: Math.max(1, Math.round((widthMm * dpi) / 25.4)),
    h: Math.max(1, Math.round((heightMm * dpi) / 25.4)),
  });

  /* ---------- Resize ---------- */

  /** Which source samples feed each output sample: area average down, linear up. */
  function axis(src, dst) {
    const step = src / dst, taps = [];
    for (let i = 0; i < dst; i++) {
      const at = [], weight = [];
      if (step > 1) {
        const a = i * step, b = Math.min(src, a + step);
        for (let s = Math.floor(a); s < b; s++) {
          at.push(s);
          weight.push((Math.min(b, s + 1) - Math.max(a, s)) / (b - a));
        }
      } else {
        const c = clamp((i + 0.5) * step - 0.5, 0, src - 1), s = Math.floor(c);
        at.push(s, Math.min(src - 1, s + 1));
        weight.push(1 - (c - s), c - s);
      }
      taps.push({ at, weight });
    }
    return taps;
  }

  /** RGBA pixels to lightness at the engraving's dot count. Averages real light. */
  function toLightness({ width, height, data }, w, h) {
    const lin = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }
    const across = axis(width, w), down = axis(height, h);
    const row = new Float32Array(width), out = new Float32Array(w * h);
    const cache = new Map();
    const shrunkRow = (sy) => {
      let r = cache.get(sy);
      if (r) return r;
      for (let x = 0, i = sy * width * 4; x < width; x++, i += 4) {
        const a = data[i + 3] / 255;
        row[x] = (0.2126 * lin[data[i]] + 0.7152 * lin[data[i + 1]] + 0.0722 * lin[data[i + 2]]) * a + 1 - a;
      }
      r = new Float32Array(w);
      for (let x = 0; x < w; x++) {
        const { at, weight } = across[x];
        let s = 0;
        for (let k = 0; k < at.length; k++) s += row[at[k]] * weight[k];
        r[x] = s;
      }
      cache.set(sy, r);
      return r;
    };
    for (let y = 0; y < h; y++) {
      const { at, weight } = down[y], o = y * w;
      for (let k = 0; k < at.length; k++) {
        const r = shrunkRow(at[k]);
        for (let x = 0; x < w; x++) out[o + x] += r[x] * weight[k];
      }
      for (let x = 0; x < w; x++) out[o + x] = clamp(toL(out[o + x]), 0, 1);
      for (const key of cache.keys()) if (key < at[0]) cache.delete(key);
    }
    return out;
  }

  /* ---------- Tone ---------- */

  /** Close to a Gaussian blur: three running averages each way. */
  function blur(src, w, h, sigma) {
    const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
    let a = Float32Array.from(src), b = new Float32Array(src.length);
    const pass = (from, to, lines, len, lineStep, step) => {
      const n = 2 * r + 1;
      for (let l = 0; l < lines; l++) {
        const o = l * lineStep, first = from[o], last = from[o + (len - 1) * step];
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += k < 0 ? first : k >= len ? last : from[o + k * step];
        for (let i = 0; i < len; i++) {
          to[o + i * step] = sum / n;
          sum += (i + r + 1 < len ? from[o + (i + r + 1) * step] : last) - (i - r >= 0 ? from[o + (i - r) * step] : first);
        }
      }
    };
    for (let k = 0; k < 3; k++) {
      pass(a, b, h, w, w, 1);
      pass(b, a, w, h, 1, w);
    }
    return a;
  }

  /**
   * black and white are the lightness values stretched to 0 and 1.
   * brightness runs -100..100, the rest 0..100.
   */
  function adjust(src, w, h, { black, white, brightness, shadows, contrast, sharpness }) {
    const out = new Float32Array(src.length);
    const span = Math.max(0.05, white - black), gamma = 2 ** (-brightness / 100), lift = shadows / 40;
    for (let i = 0; i < src.length; i++) {
      let t = clamp((src[i] - black) / span, 0, 1);
      if (gamma !== 1) t **= gamma;
      out[i] = t + lift * t * (1 - t) ** 4;
    }
    const boost = (amount, sigma) => {
      const soft = blur(out, w, h, sigma);
      for (let i = 0; i < out.length; i++) {
        const t = out[i];
        // Fades out toward both ends so blank areas stay blank and blacks stay black.
        out[i] = clamp(t + amount * (t - soft[i]) * Math.min(1, 8 * t * (1 - t)), 0, 1);
      }
    };
    if (contrast > 0) boost(contrast / 80, Math.max(2, Math.min(w, h) * 0.04));
    if (sharpness > 0) boost(sharpness / 35, 1.2);
    return out;
  }

  /** Starting slider positions for a photo, read from its spread of tones. */
  function autoAdjust(light) {
    const bins = new Uint32Array(1001);
    for (const v of light) bins[Math.round(clamp(v, 0, 1) * 1000)]++;
    const at = (share) => {
      let n = 0;
      for (let i = 0; i <= 1000; i++) if ((n += bins[i]) >= share * light.length) return i / 1000;
      return 1;
    };
    let black = Math.min(at(0.004), 0.25), white = Math.max(at(0.996), 0.45);
    if (white - black < 0.2) { black = 0; white = 1; }
    const place = (v) => clamp((v - black) / (white - black), 0.02, 0.98);
    const middle = place(at(0.5)), low = place(at(0.2));
    return {
      black,
      white,
      brightness: Math.round(clamp(-60 * Math.log2(Math.log(0.5) / Math.log(middle)), 0, 60)),
      shadows: Math.round(clamp((0.3 - low) * 200, 0, 55)),
      contrast: 30,
      sharpness: 45,
    };
  }

  /**
   * How much of the surface must be marked for each tone. The photo's range is
   * squeezed into what the surface can show, from bare to fully marked.
   * lightest is the smallest coverage that leaves a visible mark.
   */
  function toCoverage(tone, { marks, lightest }) {
    const { bare, mark } = SURFACE[marks], bareY = toY(bare), markY = toY(mark);
    const steps = 1024, table = new Float32Array(steps + 1);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, strength = marks === 'dark' ? 1 - t : t;
      const c = clamp((toY(bare + strength * (mark - bare)) - bareY) / (markY - bareY), 0, 1);
      table[i] = strength < 0.015 ? 0 : lightest + c * (1 - lightest);
    }
    return Float32Array.from(tone, (t) => table[Math.round(clamp(t, 0, 1) * steps)]);
  }

  /* ---------- Dots ---------- */

  /** Share of each nearby cell that one round burn covers. dot is its width in dot spacings. */
  function footprint(dot) {
    const r = Math.max(1, Math.ceil((dot - 1) / 2)), size = 2 * r + 1, k = new Float32Array(size * size), fine = 24;
    for (let y = 0; y < size * fine; y++) for (let x = 0; x < size * fine; x++) {
      const dx = (x + 0.5) / fine - size / 2, dy = (y + 0.5) / fine - size / 2;
      if (dx * dx + dy * dy <= (dot * dot) / 4) k[Math.floor(y / fine) * size + Math.floor(x / fine)] += 1 / (fine * fine);
    }
    return { r, size, k };
  }

  /** Expected burn per cell once every dot has spread to its real width. */
  function burnMap(fired, w, h, dot) {
    const { r, size, k } = footprint(dot), burn = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!fired[y * w + x]) continue;
      for (let j = Math.max(-r, -y); j <= r && y + j < h; j++) for (let i = Math.max(-r, -x); i <= r && x + i < w; i++) {
        const c = (y + j) * w + x + i;
        burn[c] = Math.min(1, burn[c] + k[(j + r) * size + i + r]);
      }
    }
    return burn;
  }

  // Jarvis, Judice and Ninke weights, as [across, down, share of 48].
  const SPREAD = [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]];

  /**
   * Error diffusion that counts the area each burn really covers, following the
   * printer-model approach of Pappas and Neuhoff. A dot next to burned dots adds
   * little new area, so dense regions get fewer dots and gaps stay open.
   */
  function dither(coverage, w, h, dot) {
    // Pale areas take many rows to earn their first dot, which would leave a blank strip
    // along the top. Running up to the picture on copies of its first row avoids that.
    const lead = 40, padded = new Float32Array(w * (h + lead));
    for (let y = 0; y < lead; y++) padded.set(coverage.subarray(0, w), y * w);
    padded.set(coverage, lead * w);
    return { fired: diffuse(padded, w, h + lead, dot).slice(lead * w) };
  }

  function diffuse(coverage, w, h, dot) {
    const { r, size, k } = footprint(dot);
    const fired = new Uint8Array(w * h), burn = new Float32Array(w * h), owed = new Float32Array(w * h);
    let seed = 1;
    const noise = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
    for (let y = 0; y < h; y++) {
      const dir = y % 2 ? -1 : 1;
      for (let n = 0, x = dir > 0 ? 0 : w - 1; n < w; n++, x += dir) {
        const c = y * w + x, want = coverage[c];
        if (want <= 0) continue; // Blank stays blank: tone owed by neighbours is dropped here.
        let need = want + owed[c] - burn[c];
        // Area this dot would add to cells that are already settled.
        let adds = 1 - burn[c];
        for (let j = -Math.min(r, y); j <= 0; j++) for (let i = -r; i <= r; i++) {
          if ((j === 0 && i * dir >= 0) || x + i < 0 || x + i >= w) continue;
          adds += Math.min(1 - burn[c + j * w + i], k[(j + r) * size + i + r]);
        }
        // A little noise breaks up the worm patterns even tones would otherwise form.
        if (need > adds * (0.5 + noise() * 0.12) && need > 0.02) {
          fired[c] = 1;
          need -= adds;
          for (let j = -Math.min(r, y); j <= r && y + j < h; j++) for (let i = -r; i <= r; i++) {
            if (x + i < 0 || x + i >= w) continue;
            const d = c + j * w + i;
            burn[d] = Math.min(1, burn[d] + k[(j + r) * size + i + r]);
          }
        }
        need = clamp(need, -1.5, 1.5);
        for (const [i, j, share] of SPREAD) {
          const xx = x + i * dir;
          if (xx >= 0 && xx < w && y + j < h) owed[(y + j) * w + xx] += (need * share) / 48;
        }
      }
    }
    return fired;
  }

  /* ---------- Test card ---------- */

  const LIGHT_ROW = [0.02, 0.04, 0.06, 0.08, 0.11, 0.15], DARK_ROW = [0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  const GLYPHS = {
    A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110',
    1: '00100011000010000100001000010001110', 2: '01110100010000100010001000100011111',
    3: '11111000100010000010000011000101110', 4: '00010001100101010010111110001000010',
    5: '11111100001111000001000011000101110', 6: '00110010001000011110100011000101110',
  };

  /** Even field with a set share of dots fired, ignoring how wide they burn. */
  const plainDots = (w, h, share) => dither(new Float32Array(w * h).fill(share), w, h, 1).fired;

  /** Two rows of squares: A finds the faintest visible mark, B finds where dots merge. */
  function testCard(dpi) {
    const mm = (v) => Math.round((v * dpi) / 25.4);
    const size = mm(12), pixel = Math.max(1, mm(0.36));
    const w = mm(86), h = mm(38), fired = new Uint8Array(w * h), squares = [];
    [['A', LIGHT_ROW], ['B', DARK_ROW]].forEach(([row, shares], r) => shares.forEach((share, i) => {
      const x = mm(2 + i * 14), y = mm(2 + r * 18), dots = plainDots(size, size, share);
      for (let j = 0; j < size; j++) fired.set(dots.subarray(j * size, (j + 1) * size), (y + j) * w + x);
      [row, String(i + 1)].forEach((ch, n) => {
        const left = x + n * 6 * pixel, top = y + size + pixel * 2;
        for (let j = 0; j < 7 * pixel; j++) for (let k = 0; k < 5 * pixel; k++) {
          if (GLYPHS[ch][Math.floor(j / pixel) * 5 + Math.floor(k / pixel)] === '1' && top + j < h) fired[(top + j) * w + left + k] = 1;
        }
      });
      squares.push({ label: row + (i + 1), row, share, x, y, size });
    }));
    return { w, h, fired, squares, widthMm: (w * 25.4) / dpi, heightMm: (h * 25.4) / dpi };
  }

  /** Dot width, in dot spacings, that makes this share of dots just merge into solid. */
  function dotWidthFromCard(share) {
    if (share == null) return 1.15;
    const n = 96, dots = plainDots(n, n, share);
    let lo = 1, hi = 3.5;
    for (let k = 0; k < 12; k++) {
      const mid = (lo + hi) / 2;
      let sum = 0;
      for (const v of burnMap(dots, n, n, mid)) sum += v;
      if (sum / (n * n) >= 0.97) hi = mid; else lo = mid;
    }
    return Math.round(hi * 100) / 100;
  }

  /* ---------- Files ---------- */

  function crc32(bytes) {
    let c = -1;
    for (const b of bytes) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return ~c >>> 0;
  }

  /** One-bit PNG, black where the laser fires, tagged with its DPI. */
  async function encodePng(fired, w, h, dpi) {
    const stride = Math.ceil(w / 8) + 1, raw = new Uint8Array(stride * h).fill(255);
    for (let y = 0; y < h; y++) {
      raw[y * stride] = 0;
      for (let x = 0; x < w; x++) if (fired[y * w + x]) raw[y * stride + 1 + (x >> 3)] &= ~(128 >> (x & 7));
    }
    const packed = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
    const chunk = (type, body) => {
      const out = new Uint8Array(12 + body.length), view = new DataView(out.buffer);
      view.setUint32(0, body.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(body, 8);
      view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
      return out;
    };
    const head = new Uint8Array(13), phys = new Uint8Array(9);
    new DataView(head.buffer).setUint32(0, w);
    new DataView(head.buffer).setUint32(4, h);
    head[8] = 1;
    const perMetre = Math.round(dpi / 0.0254);
    new DataView(phys.buffer).setUint32(0, perMetre);
    new DataView(phys.buffer).setUint32(4, perMetre);
    phys[8] = 1;
    const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', head), chunk('pHYs', phys), chunk('IDAT', packed), chunk('IEND', new Uint8Array(0))];
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  const trim = (n) => String(+n.toFixed(6));

  /**
   * LightBurn project holding the finished dots. speed is mm/s, power is percent.
   * LightBurn keeps embedded pictures bottom row first, so the rows are reversed.
   */
  async function lightburnFile({ fired, w, h, dpi, speed, power }) {
    if (!(speed > 0 && speed <= 20000)) throw new RangeError('speed');
    if (!(power > 0 && power <= 100)) throw new RangeError('power');
    const flipped = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) flipped.set(fired.subarray(y * w, (y + 1) * w), (h - 1 - y) * w);
    const png = await encodePng(flipped, w, h, dpi);
    let text = '';
    for (let i = 0; i < png.length; i += 32768) text += String.fromCharCode(...png.subarray(i, i + 32768));
    const width = (w * 25.4) / dpi, height = (h * 25.4) / dpi, margin = 10;
    return `<?xml version="1.0" encoding="UTF-8"?>
<LightBurnProject AppVersion="1.3.01" FormatVersion="1" MaterialHeight="0" MirrorX="False" MirrorY="False">
    <CutSetting_Img type="Image">
        <index Value="0"/>
        <name Value="Photo"/>
        <minPower Value="${trim(power)}"/>
        <maxPower Value="${trim(power)}"/>
        <speed Value="${trim(speed)}"/>
        <interval Value="${trim(25.4 / dpi)}"/>
        <dpi Value="${trim(dpi)}"/>
        <priority Value="0"/>
        <ditherMode Value="threshold"/>
        <passThrough Value="1"/>
    </CutSetting_Img>
    <Shape Type="Bitmap" CutIndex="0" W="${trim(width)}" H="${trim(height)}" Gamma="1" Contrast="0" Brightness="0" EnhanceAmount="0" EnhanceRadius="0" EnhanceDenoise="0" File="" SourceHash="0" Data="${btoa(text)}">
        <XForm>1 0 0 1 ${trim(width / 2 + margin)} ${trim(height / 2 + margin)}</XForm>
    </Shape>
    <Notes ShowOnLoad="0" Notes=""/>
</LightBurnProject>
`;
  }

  return { dotSize, axis, toLightness, adjust, autoAdjust, toCoverage, burnMap, dither, plainDots, testCard, dotWidthFromCard, encodePng, lightburnFile };
}

if (typeof module !== 'undefined') module.exports = { createEngine };
