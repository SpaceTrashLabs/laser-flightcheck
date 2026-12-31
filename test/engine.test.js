const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createEngine } = require('../engine.js');

const E = createEngine();
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const flat = (w, h, v) => new Float32Array(w * h).fill(v);

/** RGBA test image from a function returning 0-255 gray. */
function rgba(w, h, fn) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, v = fn(x, y);
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  return { width: w, height: h, data: d };
}

/** Independent PNG reader so the writer is not checked against itself. */
function readPng(buf) {
  const b = Buffer.from(buf);
  assert.equal(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const out = { idat: [] };
  for (let p = 8; p < b.length;) {
    const len = b.readUInt32BE(p), type = b.toString('latin1', p + 4, p + 8), body = b.subarray(p + 8, p + 8 + len);
    assert.equal(b.readUInt32BE(p + 8 + len), zlib.crc32(b.subarray(p + 4, p + 8 + len)), `${type} checksum`);
    if (type === 'IHDR') Object.assign(out, { w: body.readUInt32BE(0), h: body.readUInt32BE(4), depth: body[8], color: body[9] });
    if (type === 'pHYs') Object.assign(out, { ppm: body.readUInt32BE(0), unit: body[8] });
    if (type === 'IDAT') out.idat.push(body);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(out.idat)), stride = Math.ceil(out.w / 8) + 1;
  out.fired = new Uint8Array(out.w * out.h);
  for (let y = 0; y < out.h; y++) {
    assert.equal(raw[y * stride], 0, 'row filter');
    for (let x = 0; x < out.w; x++) out.fired[y * out.w + x] = (raw[y * stride + 1 + (x >> 3)] >> (7 - (x & 7))) & 1 ? 0 : 1;
  }
  return out;
}

test('dot count follows the finished size and DPI', () => {
  assert.deepEqual(E.dotSize(100, 50, 254), { w: 1000, h: 500 });
  assert.deepEqual(E.dotSize(25.4, 25.4, 300), { w: 300, h: 300 });
});

test('shrinking a fine checkerboard averages light, not pixel codes', () => {
  const g = E.toLightness(rgba(64, 64, (x, y) => ((x + y) % 2 ? 255 : 0)), 8, 8);
  // Half the light is luminance 0.5, which is lightness 0.76.
  assert.ok(Math.abs(mean(g) - 0.76) < 0.01, `got ${mean(g)}`);
});

test('transparent areas become blank paper', () => {
  const img = rgba(10, 10, () => 0);
  img.data.fill(0);
  assert.ok(Math.abs(mean(E.toLightness(img, 5, 5)) - 1) < 0.001);
});

test('a crop engraves only the chosen part of the photo', () => {
  const img = rgba(100, 60, (x, y) => (x >= 50 && y < 30 ? 255 : 0));
  const top = E.toLightness(img, 25, 15, { x: 0.5, y: 0, w: 0.5, h: 0.5 }), left = E.toLightness(img, 25, 30, { x: 0, y: 0, w: 0.5, h: 1 });
  assert.ok(Math.min(...top) > 0.99, 'the white quarter');
  assert.ok(Math.max(...left) < 0.01, 'the black half');
  const zoomed = E.toLightness(img, 200, 120, { x: 0.6, y: 0.1, w: 0.2, h: 0.2 });
  assert.ok(Math.min(...zoomed) > 0.99, 'enlarged from inside the white quarter');
});

test('see-through edges keep their own colour and report how solid they are', () => {
  const img = rgba(20, 20, () => 0);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = i % 80 < 40 ? 255 : 51;
  const light = E.toLightness(img, 20, 20), alpha = E.toAlpha(img, 20, 20);
  assert.ok(Math.max(...light) < 0.01, 'half clear black is still black');
  assert.ok(Math.abs(alpha[2] - 1) < 1e-6 && Math.abs(alpha[15] - 0.2) < 1e-6);
  assert.equal(E.toAlpha(rgba(5, 5, () => 9), 5, 5), null);
});

test('removed areas stay blank on both kinds of material', () => {
  for (const marks of ['dark', 'light']) for (const tone of [0, 0.5, 1]) {
    const cover = E.keep(E.toCoverage(flat(40, 40, tone), { marks, lightest: 0.1 }), Float32Array.from({ length: 1600 }, (_, i) => (i % 40 < 20 ? 1 : 0)));
    const { fired } = E.dither(cover, 40, 40, 1.4);
    for (let y = 0; y < 40; y++) for (let x = 20; x < 40; x++) assert.equal(fired[y * 40 + x], 0, `${marks} ${tone}`);
  }
});

test('auto settings look only at the part being kept', () => {
  const light = Float32Array.from({ length: 2000 }, (_, i) => (i < 1000 ? (i / 1000) * 0.4 : 1)), kept = Float32Array.from(light, (_, i) => (i < 1000 ? 1 : 0));
  assert.ok(E.autoAdjust(light, kept).white < 0.5);
  assert.ok(E.autoAdjust(light).white > 0.9);
  assert.deepEqual(E.autoAdjust(light, new Float32Array(2000)), E.autoAdjust(light), 'nothing kept');
});

test('enlarging keeps the picture smooth and in range', () => {
  const g = E.toLightness(rgba(4, 4, (x) => x * 85), 40, 40);
  assert.equal(g.length, 1600);
  for (let x = 1; x < 40; x++) assert.ok(g[x] >= g[x - 1] - 1e-6);
});

test('neutral settings leave tones alone', () => {
  const src = Float32Array.from({ length: 256 }, (_, i) => i / 255);
  const out = E.adjust(src, 16, 16, { black: 0, white: 1, brightness: 0, shadows: 0, contrast: 0, sharpness: 0 });
  src.forEach((v, i) => assert.ok(Math.abs(out[i] - v) < 1e-5));
});

test('shadow lift opens dark tones but keeps black black and white white', () => {
  const out = E.adjust(Float32Array.from([0, 0.15, 0.9, 1]), 4, 1, { black: 0, white: 1, brightness: 0, shadows: 100, contrast: 0, sharpness: 0 });
  assert.equal(out[0], 0);
  assert.ok(out[1] > 0.25);
  assert.ok(Math.abs(out[2] - 0.9) < 0.03);
  assert.equal(out[3], 1);
});

test('auto settings brighten a dark photo and leave a balanced one nearly alone', () => {
  const dark = E.autoAdjust(Float32Array.from({ length: 1000 }, (_, i) => (i / 1000) ** 3 * 0.6));
  const even = E.autoAdjust(Float32Array.from({ length: 1000 }, (_, i) => i / 1000));
  assert.ok(dark.shadows > even.shadows);
  assert.ok(dark.brightness > even.brightness);
  assert.ok(dark.white < 0.7);
  assert.ok(Math.abs(even.brightness) < 10);
});

test('auto settings survive a blank image', () => {
  for (const v of [0, 0.5, 1]) for (const n of Object.values(E.autoAdjust(flat(20, 20, v)))) assert.ok(Number.isFinite(n));
});

test('dark tones burn on wood, light tones burn on slate', () => {
  const t = Float32Array.from([0, 0.5, 1]);
  const wood = E.toCoverage(t, { marks: 'dark', lightest: 0 }), slate = E.toCoverage(t, { marks: 'light', lightest: 0 });
  assert.ok(wood[0] > 0.99 && wood[2] === 0 && wood[1] > 0.2 && wood[1] < 0.8);
  assert.ok(slate[2] > 0.99 && slate[0] === 0 && slate[1] > 0.2 && slate[1] < 0.8);
});

test('faint tones are raised to the lightest mark the laser can make, but blank stays blank', () => {
  const c = E.toCoverage(Float32Array.from([1, 0.95]), { marks: 'dark', lightest: 0.08 });
  assert.equal(c[0], 0);
  assert.ok(c[1] >= 0.08);
});

test('burned area matches the requested tone for narrow and wide dots', () => {
  for (const dot of [1.2, 1.4, 1.8, 2.3]) for (const want of [0.05, 0.2, 0.4, 0.6, 0.8, 0.95]) {
    const { fired } = E.dither(flat(160, 160, want), 160, 160, dot);
    const got = mean(E.burnMap(fired, 160, 160, dot));
    assert.ok(Math.abs(got - want) < 0.03, `dot ${dot}, wanted ${want}, got ${got.toFixed(3)}`);
  }
});

test('wide dots fire less often than narrow ones for the same tone', () => {
  const count = (dot) => mean(E.dither(flat(120, 120, 0.6), 120, 120, dot).fired);
  assert.ok(count(2) < count(1.4) * 0.85);
});

test('blank stays blank and solid stays solid', () => {
  assert.equal(mean(E.dither(flat(50, 50, 0), 50, 50, 1.5).fired), 0);
  assert.ok(mean(E.burnMap(E.dither(flat(50, 50, 1), 50, 50, 1.5).fired, 50, 50, 1.5)) > 0.985);
});

test('a dark area does not leak dots into the blank area beside it', () => {
  const w = 80, h = 40, t = flat(w, h, 0);
  for (let y = 0; y < h; y++) for (let x = 0; x < 40; x++) t[y * w + x] = 0.9;
  const { fired } = E.dither(t, w, h, 1.5);
  for (let y = 0; y < h; y++) for (let x = 43; x < w; x++) assert.equal(fired[y * w + x], 0, `stray dot at ${x},${y}`);
});

test('test card squares fire the share of dots they are labelled with', () => {
  const card = E.testCard(254);
  assert.equal(card.squares.length, 12);
  for (const s of card.squares) {
    let n = 0;
    for (let y = s.y; y < s.y + s.size; y++) for (let x = s.x; x < s.x + s.size; x++) n += card.fired[y * card.w + x];
    assert.ok(Math.abs(n / s.size ** 2 - s.share) < 0.012, `${s.label}: ${n / s.size ** 2} vs ${s.share}`);
  }
  assert.ok(Math.abs(card.w / 254 * 25.4 - card.widthMm) < 0.2);
});

test('pale areas start with dots right away instead of an empty strip', () => {
  for (const share of [0.02, 0.04, 0.08]) {
    const edge = mean(E.plainDots(200, 200, share).subarray(0, 200 * 15));
    assert.ok(edge > share * 0.6 && edge < share * 1.5, `share ${share}, top strip ${edge.toFixed(4)}`);
  }
});

test('test card scales with DPI and keeps its physical size', () => {
  const a = E.testCard(254), b = E.testCard(400);
  assert.ok(Math.abs(a.widthMm - b.widthMm) < 0.2);
  assert.ok(b.w > a.w * 1.5);
});

test('reading the card recovers the dot width that would have produced it', () => {
  const shares = E.testCard(254).squares.filter((s) => s.row === 'B').map((s) => s.share);
  for (const real of [1.3, 1.6, 2.0]) {
    const first = shares.find((s) => mean(E.burnMap(E.plainDots(96, 96, s), 96, 96, real)) >= 0.97) ?? null;
    const read = E.dotWidthFromCard(first);
    assert.ok(Math.abs(read - real) < 0.25, `real ${real}, read ${read} from ${first}`);
  }
  assert.ok(E.dotWidthFromCard(null) >= 1 && E.dotWidthFromCard(null) < 1.3);
});

test('PNG is one bit per dot, carries the DPI, and round-trips exactly', async () => {
  const w = 37, h = 11, fired = Uint8Array.from({ length: w * h }, (_, i) => (i * 7) % 3 === 0 ? 1 : 0);
  const png = readPng(await E.encodePng(fired, w, h, 254));
  assert.deepEqual([png.w, png.h, png.depth, png.color, png.ppm, png.unit], [w, h, 1, 0, 10000, 1]);
  assert.deepEqual(png.fired, fired);
});

test('LightBurn file places the image at true size with pass-through on', async () => {
  const w = 1000, h = 500, fired = new Uint8Array(w * h);
  fired[3] = 1;
  const xml = await E.lightburnFile({ fired, w, h, dpi: 254, speed: 250, power: 18.5 });
  const val = (tag) => xml.match(new RegExp(`<${tag} Value="([^"]+)"`))?.[1];
  assert.equal(val('passThrough'), '1');
  assert.equal(val('interval'), '0.1');
  assert.equal(val('speed'), '250');
  assert.equal(val('maxPower'), '18.5');
  assert.equal(val('minPower'), '18.5');
  const s = xml.match(/<Shape Type="Bitmap"[^>]*W="([\d.]+)" H="([\d.]+)"[^>]*Data="([^"]+)"/);
  assert.deepEqual([+s[1], +s[2]], [100, 50]);
  // LightBurn keeps embedded pictures bottom row first; stored the usual way they load upside down.
  const stored = readPng(Buffer.from(s[3], 'base64')).fired;
  assert.equal(stored[(h - 1) * w + 3], 1);
  assert.equal(stored[3], 0);
});

test('LightBurn file refuses missing or impossible settings', async () => {
  const base = { fired: new Uint8Array(100), w: 10, h: 10, dpi: 254, speed: 100, power: 20 };
  for (const bad of [{ speed: 0 }, { speed: NaN }, { power: 0 }, { power: 101 }, { power: undefined }]) await assert.rejects(E.lightburnFile({ ...base, ...bad }), RangeError);
});

test('a 200 x 200 mm engraving finishes quickly', () => {
  const n = 2000, t0 = performance.now();
  E.dither(Float32Array.from({ length: n * n }, (_, i) => (i % n) / n), n, n, 1.5);
  assert.ok(performance.now() - t0 < 3000);
});
