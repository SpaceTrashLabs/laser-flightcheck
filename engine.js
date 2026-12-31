/*
 * Photo to laser dots. No DOM and no dependencies, so the same code runs in the
 * page, in a worker (which is built from this function's source) and in Node.
 *
 * Images move through as flat arrays, row by row:
 *   lightness  0 black .. 1 white, spaced the way eyes see it (CIE L* / 100)
 *   alpha      0 removed .. 1 kept, for see-through pictures and removed backgrounds
 *   coverage   0 blank .. 1 fully burned, share of the surface that is marked
 *   fired      1 where the laser fires, 0 where it does not
 *
 * A crop is { x, y, w, h } in shares of the photo's width and height.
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

  /* ---------- Crop ---------- */

  const WHOLE = { x: 0, y: 0, w: 1, h: 1 }, SMALLEST = 0.02;

  /**
   * The crop after dragging a handle ('move', or compass points such as 'n' and 'se')
   * by dx, dy. ratio, when given, is the fixed width over height and needs a corner handle.
   */
  function moveCrop({ x, y, w, h }, handle, dx, dy, ratio) {
    if (handle === 'move') return { x: clamp(x + dx, 0, 1 - w), y: clamp(y + dy, 0, 1 - h), w, h };
    const west = handle.includes('w'), north = handle.includes('n');
    if (!west && !handle.includes('e')) dx = 0;
    if (!north && !handle.includes('s')) dy = 0;
    const roomW = west ? x + w : 1 - x, roomH = north ? y + h : 1 - y;
    let toW = clamp(west ? w - dx : w + dx, SMALLEST, roomW), toH = clamp(north ? h - dy : h + dy, SMALLEST, roomH);
    if (ratio) {
      // Follow whichever direction was dragged further.
      toW = Math.min(Math.abs(dx) >= Math.abs(dy) * ratio ? toW : toH * ratio, roomW, roomH * ratio);
      toH = toW / ratio;
    }
    return { x: west ? x + w - toW : x, y: north ? y + h - toH : y, w: toW, h: toH };
  }

  /** The crop reshaped to a width over height, keeping its middle and, where it fits, its area. */
  function shapeCrop({ x, y, w, h }, ratio) {
    let toW = Math.sqrt(w * h * ratio);
    toW = Math.min(toW, 1, ratio);
    const toH = toW / ratio;
    return { x: clamp(x + (w - toW) / 2, 0, 1 - toW), y: clamp(y + (h - toH) / 2, 0, 1 - toH), w: toW, h: toH };
  }

  /* ---------- Resize ---------- */

  /**
   * Which source samples feed each output sample: area average down, linear up.
   * start and span pick the stretch of the source to use.
   */
  function axis(src, dst, start = 0, span = src) {
    const step = span / dst, taps = [];
    for (let i = 0; i < dst; i++) {
      const at = [], weight = [];
      if (step > 1) {
        const a = Math.min(start + i * step, src - 1), b = Math.min(src, a + step);
        for (let s = Math.floor(a); s < b; s++) {
          at.push(s);
          weight.push((Math.min(b, s + 1) - Math.max(a, s)) / (b - a));
        }
      } else {
        const c = clamp(start + (i + 0.5) * step - 0.5, 0, src - 1), s = Math.floor(c);
        at.push(s, Math.min(src - 1, s + 1));
        weight.push(1 - (c - s), c - s);
      }
      taps.push({ at, weight });
    }
    return taps;
  }

  /** Resizes one plane of numbers. readRow(y, row) fills in a source row when it is needed. */
  function resample(readRow, width, height, w, h, crop = WHOLE) {
    const across = axis(width, w, crop.x * width, crop.w * width), down = axis(height, h, crop.y * height, crop.h * height);
    const row = new Float32Array(width), out = new Float32Array(w * h), cache = new Map();
    const resizedRow = (sy) => {
      let r = cache.get(sy);
      if (r) return r;
      readRow(sy, row);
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
        const r = resizedRow(at[k]);
        for (let x = 0; x < w; x++) out[o + x] += r[x] * weight[k];
      }
      for (const key of cache.keys()) if (key < at[0]) cache.delete(key);
    }
    return out;
  }

  const resize = (plane, width, height, w, h, crop) => resample((y, row) => row.set(plane.subarray(y * width, (y + 1) * width)), width, height, w, h, crop);

  /** How solid the picture is at the engraving's dot count, or null when all of it is. */
  function toAlpha({ width, height, data }, w, h, crop) {
    let clear = false;
    for (let i = 3; i < data.length && !clear; i += 4) clear = data[i] < 255;
    return clear ? resample((y, row) => { for (let x = 0, i = y * width * 4 + 3; x < width; x++, i += 4) row[x] = data[i] / 255; }, width, height, w, h, crop) : null;
  }

  /** RGBA pixels to lightness at the engraving's dot count. Averages real light. */
  function toLightness({ width, height, data }, w, h, crop) {
    const lin = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }
    const out = resample((y, row) => {
      for (let x = 0, i = y * width * 4; x < width; x++, i += 4) row[x] = (0.2126 * lin[data[i]] + 0.7152 * lin[data[i + 1]] + 0.0722 * lin[data[i + 2]]) * (data[i + 3] / 255);
    }, width, height, w, h, crop);
    // See-through pixels count for less, so edges keep the colour of the solid part.
    const alpha = toAlpha({ width, height, data }, w, h, crop);
    for (let i = 0; i < out.length; i++) out[i] = clamp(toL(!alpha ? out[i] : alpha[i] > 0.001 ? out[i] / alpha[i] : 1), 0, 1);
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

  /** Starting slider positions for a photo, read from the spread of tones in the part being kept. */
  function autoAdjust(light, alpha) {
    const bins = new Uint32Array(1001);
    let total = 0;
    for (let i = 0; i < light.length; i++) if (!alpha || alpha[i] > 0.5) { bins[Math.round(clamp(light[i], 0, 1) * 1000)]++; total++; }
    if (!total) return autoAdjust(light);
    const at = (share) => {
      let n = 0;
      for (let i = 0; i <= 1000; i++) if ((n += bins[i]) >= share * total) return i / 1000;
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

  /** Blanks the removed parts. Works on coverage, so blank means unburned on every material. */
  function keep(coverage, alpha) {
    for (let i = 0; i < coverage.length; i++) coverage[i] = alpha[i] < 0.04 ? 0 : coverage[i] * alpha[i];
    return coverage;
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

  /* ---------- Cut outline ---------- */

  /**
   * Where to cut, in mm from the picture's top left corner with y running down.
   * shape is 'rect', 'oval' or 'subject'. gap is the space left around the picture, or
   * around the kept part of it for 'subject', which also needs alpha (w x h).
   */
  function outline({ shape, width, height, gap, corner = 0, alpha, w, h }) {
    if (shape === 'subject') return traceSubject(alpha, w, h, width, height, gap);
    const box = { shape, left: -gap, top: -gap, right: width + gap, bottom: height + gap };
    return shape === 'rect' ? { ...box, corner: Math.min(corner, width / 2 + gap, height / 2 + gap) } : box;
  }

  /** Alpha that trims the picture to the shape being cut, or null when nothing sticks out. */
  function trim({ shape, width, height, gap, corner = 0 }, w, h) {
    const oval = shape === 'oval', r = Math.min(corner - gap, width / 2, height / 2);
    if (!oval && !(shape === 'rect' && r > 0)) return null;
    const alpha = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const mx = ((x + 0.5) / w) * width, my = ((y + 0.5) / h) * height;
      const dx = oval ? (2 * mx) / width - 1 : Math.max(r - mx, mx - width + r, 0) / r, dy = oval ? (2 * my) / height - 1 : Math.max(r - my, my - height + r, 0) / r;
      alpha[y * w + x] = dx * dx + dy * dy <= 1 ? 1 : 0;
    }
    return alpha;
  }

  /** Squared distance from each cell to the nearest cell where seed is set (Felzenszwalb and Huttenlocher). */
  function distances(seed, w, h) {
    const far = 1e12, d = Float64Array.from(seed, (v) => (v ? 0 : far)), n = Math.max(w, h);
    const f = new Float64Array(n), low = new Int32Array(n), from = new Float64Array(n + 1);
    const line = (at, step, len) => {
      for (let i = 0; i < len; i++) f[i] = d[at + i * step];
      let k = 0;
      low[0] = 0; from[0] = -Infinity; from[1] = Infinity;
      for (let q = 1; q < len; q++) {
        let s;
        while ((s = (f[q] + q * q - f[low[k]] - low[k] * low[k]) / (2 * (q - low[k]))) <= from[k]) k--;
        low[++k] = q; from[k] = s; from[k + 1] = Infinity;
      }
      for (let q = 0, j = 0; q < len; q++) {
        while (from[j + 1] < q) j++;
        d[at + q * step] = (q - low[j]) ** 2 + f[low[j]];
      }
    };
    for (let x = 0; x < w; x++) line(x, w, h);
    for (let y = 0; y < h; y++) line(y * w, 1, w);
    return d;
  }

  // Which cell sides the line crosses for each mix of inside corners (top left 1, top right 2,
  // bottom right 4, bottom left 8), as [from, to] pairs that keep the inside on the right.
  const T = 0, R = 1, B = 2, L = 3;
  const CROSSINGS = [[], [T, L], [R, T], [R, L], [B, R], [T, L, B, R], [B, T], [B, L], [L, B], [T, B], [R, T, L, B], [R, B], [L, R], [T, R], [L, T], []];

  function traceSubject(alpha, w, h, width, height, gap) {
    const cell = Math.max(width / w, height / h, Math.max(width, height) / 800);
    const gw = Math.max(1, Math.round(width / cell)), gh = Math.max(1, Math.round(height / cell)), pad = Math.ceil(gap / cell) + 4;
    const W = gw + 2 * pad, H = gh + 2 * pad, small = resize(alpha, w, h, gw, gh), inside = new Uint8Array(W * H);
    let any = false;
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (small[y * gw + x] > 0.5) { inside[(y + pad) * W + x + pad] = 1; any = true; }
    if (!any) return null;

    const out = distances(inside, W, H), within = distances(inside.map((v) => 1 - v), W, H);
    const field = blur(Float32Array.from(out, (v, i) => (inside[i] ? 0.5 - Math.sqrt(within[i]) : Math.sqrt(v) - 0.5) - gap / cell), W, H, 1);

    // Each side of a cell has a number, and next says which side the line reaches after it.
    const next = new Map(), side = (x, y, s) => (s === T ? 2 * (y * W + x) : s === B ? 2 * ((y + 1) * W + x) : s === L ? 2 * (y * W + x) + 1 : 2 * (y * W + x + 1) + 1);
    for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
      const i = y * W + x, ways = CROSSINGS[(field[i] < 0) | ((field[i + 1] < 0) << 1) | ((field[i + W + 1] < 0) << 2) | ((field[i + W] < 0) << 3)];
      for (let k = 0; k < ways.length; k += 2) next.set(side(x, y, ways[k]), side(x, y, ways[k + 1]));
    }
    const point = (s) => {
      const i = s >> 1, down = s & 1, a = field[i], t = a / (a - field[down ? i + W : i + 1]);
      return [(((i % W) + (down ? 0 : t) - pad + 0.5) * width) / gw, ((Math.floor(i / W) + (down ? t : 0) - pad + 0.5) * height) / gh];
    };
    const loops = [];
    while (next.size) {
      const loop = [];
      let s = next.keys().next().value, turn = 0;
      while (next.has(s)) { loop.push(point(s)); const to = next.get(s); next.delete(s); s = to; }
      loop.forEach(([x, y], i) => { const [u, v] = loop[(i + 1) % loop.length]; turn += x * v - u * y; });
      // Holes run the other way round. Cutting them would leave loose pieces inside the subject.
      if (turn > 0) loops.push(simplify(loop, cell * 0.15));
    }
    const xs = loops.flatMap((l) => l.map((p) => p[0])), ys = loops.flatMap((l) => l.map((p) => p[1])), least = (v) => v.reduce((m, n) => Math.min(m, n)), most = (v) => v.reduce((m, n) => Math.max(m, n));
    return loops.length ? { shape: 'subject', loops, left: least(xs), top: least(ys), right: most(xs), bottom: most(ys) } : null;
  }

  /** Drops points of a closed loop that sit within reach of the line without them (Douglas and Peucker). */
  function simplify(loop, reach) {
    const n = loop.length, kept = new Uint8Array(n + 1), at = (i) => loop[i % n];
    let half = 0, best = -1;
    loop.forEach(([x, y], i) => { const d = Math.hypot(x - loop[0][0], y - loop[0][1]); if (d > best) { best = d; half = i; } });
    kept[0] = kept[half] = 1;
    const todo = [[0, half], [half, n]];
    while (todo.length) {
      const [a, b] = todo.pop(), [x, y] = at(a), dx = at(b)[0] - x, dy = at(b)[1] - y, len = Math.hypot(dx, dy) || 1;
      let far = reach, split = 0;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs((at(i)[0] - x) * dy - (at(i)[1] - y) * dx) / len;
        if (d > far) { far = d; split = i; }
      }
      if (split) { kept[split] = 1; todo.push([a, split], [split, b]); }
    }
    return loop.filter((_, i) => kept[i]);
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

  const text = (n) => String(+n.toFixed(6));
  function base64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(s);
  }

  /**
   * Picture and cut line together at true size, for software that does not read LightBurn files.
   * The picture uses xlink:href because Inkscape 1.2 leaves it out with a plain href.
   */
  async function svgFile({ fired, w, h, dpi, outline: o }) {
    const width = (w * 25.4) / dpi, height = (h * 25.4) / dpi, short = (n) => String(+n.toFixed(3));
    const left = Math.min(0, o.left), top = Math.min(0, o.top), across = short(Math.max(width, o.right) - left), down = short(Math.max(height, o.bottom) - top);
    const line = 'fill="none" stroke="#ff0000" stroke-width="0.1"';
    const cut = o.shape === 'rect' ? `<rect x="${short(o.left)}" y="${short(o.top)}" width="${short(o.right - o.left)}" height="${short(o.bottom - o.top)}" rx="${short(o.corner)}" ${line}/>`
      : o.shape === 'oval' ? `<ellipse cx="${short((o.left + o.right) / 2)}" cy="${short((o.top + o.bottom) / 2)}" rx="${short((o.right - o.left) / 2)}" ry="${short((o.bottom - o.top) / 2)}" ${line}/>`
        : `<path d="${o.loops.map((l) => `M${l.map(([x, y]) => `${short(x)} ${short(y)}`).join('L')}Z`).join('')}" ${line}/>`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${across}mm" height="${down}mm" viewBox="${short(left)} ${short(top)} ${across} ${down}">
  <image x="0" y="0" width="${short(width)}" height="${short(height)}" preserveAspectRatio="none" style="image-rendering:pixelated" xlink:href="data:image/png;base64,${base64(await encodePng(fired, w, h, dpi))}"/>
  ${cut}
</svg>
`;
  }

  /**
   * LightBurn project holding the finished dots and, when cut is given, its outline on a
   * second layer that runs after the picture. Speeds are mm/s, powers are percent.
   * LightBurn keeps embedded pictures bottom row first, so the rows are reversed.
   */
  async function lightburnFile({ fired, w, h, dpi, speed, power, cut }) {
    for (const layer of cut ? [{ speed, power }, cut] : [{ speed, power }]) {
      if (!(layer.speed > 0 && layer.speed <= 20000)) throw new RangeError('speed');
      if (!(layer.power > 0 && layer.power <= 100)) throw new RangeError('power');
    }
    const flipped = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) flipped.set(fired.subarray(y * w, (y + 1) * w), (h - 1 - y) * w);
    const width = (w * 25.4) / dpi, height = (h * 25.4) / dpi, margin = 10;
    // LightBurn measures from the bottom left, so y is turned over. Everything stays clear of the bed's edges.
    const left = margin - Math.min(0, cut ? cut.outline.left : 0), bottom = margin - Math.min(0, cut ? height - cut.outline.bottom : 0);
    const x = (v) => text(left + v), y = (v) => text(bottom + height - v);
    return `<?xml version="1.0" encoding="UTF-8"?>
<LightBurnProject AppVersion="1.3.01" FormatVersion="1" MaterialHeight="0" MirrorX="False" MirrorY="False">
    <CutSetting_Img type="Image">
        <index Value="0"/>
        <name Value="Photo"/>
        <minPower Value="${text(power)}"/>
        <maxPower Value="${text(power)}"/>
        <speed Value="${text(speed)}"/>
        <interval Value="${text(25.4 / dpi)}"/>
        <dpi Value="${text(dpi)}"/>
        <priority Value="0"/>
        <ditherMode Value="threshold"/>
        <passThrough Value="1"/>
    </CutSetting_Img>${cut ? `
    <CutSetting type="Cut">
        <index Value="1"/>
        <name Value="Cut"/>
        <minPower Value="${text(cut.power)}"/>
        <maxPower Value="${text(cut.power)}"/>
        <speed Value="${text(cut.speed)}"/>
        <priority Value="1"/>
    </CutSetting>` : ''}
    <Shape Type="Bitmap" CutIndex="0" W="${text(width)}" H="${text(height)}" Gamma="1" Contrast="0" Brightness="0" EnhanceAmount="0" EnhanceRadius="0" EnhanceDenoise="0" File="" SourceHash="0" Data="${base64(await encodePng(flipped, w, h, dpi))}">
        <XForm>1 0 0 1 ${x(width / 2)} ${y(height / 2)}</XForm>
    </Shape>
${cut ? cutShapes(cut.outline, x, y) : ''}    <Notes ShowOnLoad="0" Notes=""/>
</LightBurnProject>
`;
  }

  function cutShapes(o, x, y) {
    const wide = o.right - o.left, tall = o.bottom - o.top;
    const shape = (type, size, place, body = '') => `    <Shape Type="${type}" CutIndex="1"${size}>\n        <XForm>1 0 0 1 ${place}</XForm>\n${body}    </Shape>\n`;
    const middle = `${x((o.left + o.right) / 2)} ${y((o.top + o.bottom) / 2)}`;
    if (o.shape === 'rect') return shape('Rect', ` W="${text(wide)}" H="${text(tall)}" Cr="${text(o.corner)}"`, middle);
    if (o.shape === 'oval') return shape('Ellipse', ` Rx="${text(wide / 2)}" Ry="${text(tall / 2)}"`, middle);
    return o.loops.map((loop) => shape('Path', '', '0 0', `        <VertList>${loop.map(([px, py]) => `V${x(px)} ${y(py)}c0x1c1x1`).join('')}</VertList>\n        <PrimList>LineClosed</PrimList>\n`)).join('');
  }

  return {
    dotSize, moveCrop, shapeCrop, axis, resample, resize, toAlpha, toLightness, blur, adjust, autoAdjust, toCoverage, keep, burnMap, dither,
    plainDots, testCard, dotWidthFromCard, outline, trim, encodePng, svgFile, lightburnFile,
  };
}

if (typeof module !== 'undefined') module.exports = { createEngine };
