/*
 * Finds the subject of a photo so the background can be left blank. Runs U-2-Net (small
 * version, Qin and others, 2020) on 320 x 320 pixels, then sharpens the edge against the
 * photo. The weights are in model/u2netp.js, which the page fetches when it is first needed.
 * No DOM, so it runs in the same worker as engine.js and in Node.
 */
function createBackground(E) {
  'use strict';

  const SIZE = 320;
  // tools/conv.ts, compiled. It does the 3x3 convolutions, which are nearly all of the work.
  const KERNEL = 'AGFzbQEAAAABDwFgC39/f39/f39/f39/AAMCAQAFAwEAAQcRAgRjb252AAAGbWVtb3J5AgAKxQQBwgQCDX8KeyAGQQNqQXxxQQJ0IQwgCUECdCIRIAcgCEEBdGpsIRMgCCARbCESIAhBAnQhDQNAIAUgC0oEQCACIAtBAnRqKgIA/RMhGEEAIQkDQCAHIAlKBEAgAyAHIAtsIAlqIAxsaiEPQQAhBgNAIAYgDEkEQCAGIA9qIBj9CwQAIAZBEGohBgwBCwsgASAEIAtsQSRsaiEGIAAgCSARbGohDkEAIRADQCAEIBBKBEAgBv0JAgAhGSAG/QkCBCEaIAb9CQIIIRsgBv0JAgwhHCAG/QkCECEdIAb9CQIUIR4gBv0JAhghHyAG/QkCHCEgIAb9CQIgISEgDiASaiIUIBJqIRVBACEIA0AgCCAMSQRAIAggD2oiFiAW/QAEACAZIAggDmoiFv0ABAD95gH95AEgGiANIBZq/QAEAP3mAf3kASAbIBYgDUEBdCIWav0ABAD95gH95AEgHCAIIBRqIhf9AAQA/eYB/eQBIB0gDSAXav0ABAD95gH95AEgHiAWIBdq/QAEAP3mAf3kASAfIAggFWoiF/0ABAD95gH95AEgICANIBdq/QAEAP3mAf3kASAhIBYgF2r9AAQA/eYB/eQB/QsEACAIQRBqIQgMAQsLIAZBJGohBiAOIBNqIQ4gEEEBaiEQDAELCyAKBEBBACEGA0AgBiAMSQRAIAYgD2oiCCAI/QAEAP0MAAAAAAAAAAAAAAAAAAAAAP3pAf0LBAAgBkEQaiEGDAELCwsgCUEBaiEJDAELCyALQQFqIQsMAQsLCw==';

  const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

  function fromHalf(v) {
    const sign = v & 0x8000 ? -1 : 1, e = (v >> 10) & 31, m = v & 1023;
    return sign * (e ? 2 ** (e - 15) * (1 + m / 1024) : (2 ** -14 * m) / 1024);
  }

  /* An image here is { data, count, size }: count square planes, one after another. */

  function join(a, b) {
    const data = new Float32Array(a.data.length + b.data.length);
    data.set(a.data);
    data.set(b.data, a.data.length);
    return { data, count: a.count + b.count, size: a.size };
  }

  /** Halves the size, keeping the largest of each four pixels. */
  function halve({ data, count, size }) {
    const half = size / 2, out = new Float32Array(count * half * half);
    for (let c = 0, o = 0; c < count; c++) for (let y = 0; y < half; y++) for (let x = 0, i = (c * size + 2 * y) * size; x < half; x++, i += 2) {
      out[o++] = Math.max(data[i], data[i + 1], data[i + size], data[i + size + 1]);
    }
    return { data: out, count, size: half };
  }

  /** Enlarges to the size of like, blending between pixels. */
  function enlarge({ data, count, size }, { size: to }) {
    const taps = E.axis(size, to), a = Int32Array.from(taps, (t) => t.at[0]), b = Int32Array.from(taps, (t) => t.at[1]), wb = Float32Array.from(taps, (t) => t.weight[1]);
    const out = new Float32Array(count * to * to);
    for (let c = 0, o = 0; c < count; c++) for (let y = 0; y < to; y++) {
      const p = (c * size + a[y]) * size, q = (c * size + b[y]) * size, v = wb[y];
      for (let x = 0; x < to; x++, o++) {
        const u = wb[x], top = data[p + a[x]] * (1 - u) + data[p + b[x]] * u, low = data[q + a[x]] * (1 - u) + data[q + b[x]] * u;
        out[o] = top * (1 - v) + low * v;
      }
    }
    return { data: out, count, size: to };
  }

  /** Runs the network. rgb is three planes of 320 x 320 from 0 to 1; the result is 0 background .. 1 subject. */
  async function predict(rgb, model) {
    const half = new Uint16Array(bytes(model).buffer), { instance } = await WebAssembly.instantiate(bytes(KERNEL)), { conv, memory } = instance.exports;
    // Memory holds the weights, then a layer's input (128 planes at most) and its output (64).
    const weightsAt = 1024, inputAt = weightsAt + half.length * 4, outputAt = inputAt + 128 * (SIZE + 5) * (SIZE + 2) * 4;
    memory.grow(Math.ceil((outputAt + 64 * SIZE * SIZE * 4) / 65536));
    const floats = new Float32Array(memory.buffer);
    for (let i = 0; i < half.length; i++) floats[weightsAt / 4 + i] = fromHalf(half[i]);

    // Layers take their weights in the order they run, so the calls below must follow the original network.
    let used = weightsAt;
    const layer = ({ data, count, size }, outputs, spread = 1, relu = true) => {
      const stride = size + 2 * spread + 3, tall = size + 2 * spread, wide = (size + 3) & ~3;
      floats.fill(0, inputAt / 4, inputAt / 4 + count * stride * tall);
      for (let c = 0; c < count; c++) for (let y = 0; y < size; y++) {
        const from = (c * size + y) * size;
        floats.set(data.subarray(from, from + size), inputAt / 4 + (c * tall + y + spread) * stride + spread);
      }
      const bias = used + count * outputs * 36;
      conv(inputAt, used, bias, outputAt, count, outputs, size, size, spread, stride, relu);
      used = bias + outputs * 4;
      const out = new Float32Array(outputs * size * size);
      for (let r = 0; r < outputs * size; r++) out.set(floats.subarray(outputAt / 4 + r * wide, outputAt / 4 + r * wide + size), r * size);
      return { data: out, count: outputs, size };
    };
    const add = (a, b) => { for (let i = 0; i < a.data.length; i++) a.data[i] += b.data[i]; return a; };

    /** A small U of its own: down through depth - 2 halvings and back up. */
    const block = (x, depth) => {
      const start = layer(x, 64), down = [layer(start, 16)];
      while (down.length < depth - 1) down.push(layer(halve(down[down.length - 1]), 16));
      let up = layer(down[depth - 2], 16, 2);
      for (let k = depth - 2; k >= 0; k--) up = layer(join(k < depth - 2 ? enlarge(up, down[k]) : up, down[k]), k ? 16 : 64);
      return add(up, start);
    };
    /** The same idea at one size, looking further out instead of shrinking. */
    const flatBlock = (x) => {
      const start = layer(x, 64), a = layer(start, 16), b = layer(a, 16, 2), c = layer(b, 16, 4), d = layer(c, 16, 8);
      return add(layer(join(layer(join(layer(join(d, c), 16, 4), b), 16, 2), a), 64), start);
    };

    const mean = [0.485, 0.456, 0.406], spread = [0.229, 0.224, 0.225], plane = SIZE * SIZE;
    const down = [block({ data: rgb.map((v, i) => (v - mean[Math.floor(i / plane)]) / spread[Math.floor(i / plane)]), count: 3, size: SIZE }, 7)];
    for (const depth of [6, 5, 4]) down.push(block(halve(down[down.length - 1]), depth));
    down.push(flatBlock(halve(down[3])));
    let up = flatBlock(halve(down[4]));
    const views = [up];
    up = flatBlock(join(enlarge(up, down[4]), down[4]));
    views.unshift(up);
    for (let k = 3; k >= 0; k--) views.unshift(up = block(join(enlarge(up, down[k]), down[k]), 7 - k));

    // Six guesses, coarse to fine, mixed by the last few weights.
    const guesses = views.map((v) => enlarge(layer(v, 1, 1, false), { size: SIZE }).data), mix = floats.subarray(used / 4, used / 4 + 7);
    if (used + 28 !== inputAt) throw new Error('The background model does not match this version of the page.');
    return Float32Array.from(guesses[0], (_, i) => 1 / (1 + Math.exp(-guesses.reduce((s, g, k) => s + g[i] * mix[k], mix[6]))));
  }

  /** Clears specks: separate bits smaller than a fiftieth of the largest one. */
  function clearSpecks(mask, w, h) {
    const group = new Int32Array(w * h), sizes = [0], queue = new Int32Array(w * h);
    for (let i = 0; i < mask.length; i++) {
      if (group[i] || mask[i] < 0.3) continue;
      const id = sizes.length;
      let n = 1;
      queue[0] = i;
      group[i] = id;
      for (let k = 0; k < n; k++) {
        const c = queue[k], x = c % w;
        for (const d of [x ? c - 1 : -1, x < w - 1 ? c + 1 : -1, c - w, c + w]) if (d >= 0 && d < mask.length && !group[d] && mask[d] >= 0.3) { group[d] = id; queue[n++] = d; }
      }
      sizes.push(n);
    }
    const least = sizes.reduce((a, b) => Math.max(a, b)) / 50;
    return mask.map((v, i) => (group[i] && sizes[group[i]] >= least ? v : 0));
  }

  /** Moves the soft edge of a coarse mask onto the edges in the photo (guided filter, He and others). */
  function sharpen(mask, photo, crop, w, h) {
    const scale = Math.min(1, 800 / Math.max(w, h)), sw = Math.max(1, Math.round(w * scale)), sh = Math.max(1, Math.round(h * scale));
    const p = E.resize(mask, SIZE, SIZE, sw, sh), guide = E.toLightness(photo, sw, sh, crop), reach = Math.max(1, Math.max(sw, sh) / 160);
    const soft = (plane) => E.blur(plane, sw, sh, reach), times = (a, b) => a.map((v, i) => v * b[i]);
    const mp = soft(p), mg = soft(guide), gp = soft(times(guide, p)), gg = soft(times(guide, guide));
    const slope = gp.map((v, i) => (v - mg[i] * mp[i]) / (gg[i] - mg[i] * mg[i] + 1e-3)), offset = mp.map((v, i) => v - slope[i] * mg[i]);
    const a = E.resize(soft(slope), sw, sh, w, h), b = E.resize(soft(offset), sw, sh, w, h), full = E.toLightness(photo, w, h, crop);
    return Uint8Array.from(full, (v, i) => {
      const t = Math.min(1, Math.max(0, (a[i] * v + b[i] - 0.2) / 0.6));
      return Math.round(255 * t * t * (3 - 2 * t));
    });
  }

  /**
   * How much of each pixel is subject, 0 to 255, for the crop of a photo at w x h pixels.
   * Returns null when nothing in it stands out.
   */
  async function findSubject(photo, crop, w, h, model) {
    const { width, height, data } = photo, rgb = new Float32Array(3 * SIZE * SIZE);
    for (let c = 0; c < 3; c++) {
      rgb.set(E.resample((y, row) => {
        for (let x = 0, i = y * width * 4; x < width; x++, i += 4) row[x] = 1 + ((data[i + c] / 255 - 1) * data[i + 3]) / 255;
      }, width, height, SIZE, SIZE, crop), c * SIZE * SIZE);
    }
    const most = rgb.reduce((a, b) => Math.max(a, b), 0.01), mask = await predict(rgb.map((v) => v / most), model);
    const high = mask.reduce((a, b) => Math.max(a, b)), low = mask.reduce((a, b) => Math.min(a, b));
    if (high < 0.5) return null;
    return sharpen(clearSpecks(mask.map((v) => (v - low) / (high - low)), SIZE, SIZE), photo, crop, w, h);
  }

  return { predict, findSubject };
}

if (typeof module !== 'undefined') module.exports = { createBackground };
